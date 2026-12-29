# API Interface (Source of Truth)

The pfSense Codex pilot uses the existing installer, signed config and cron endpoints with `X-Wrapper-Platform: freebsd-amd64`. The config carries the effective host grant in `engine_options.native_full_access`. The independent FreeBSD client defaults to 0.171.0 when the package bakery is enabled and seeded. An unseeded store preserves existing clients and returns `503 pfsense_packages_unavailable` for fresh installations. See [platform and update semantics](pfsense-codex-pilot.md).

## Android engine quotas

`GET /companion/v1/quotas` uses the paired-device Bearer token and requires
`admin.read` and `auth.read_metadata`, rechecked before returning the snapshot. It returns `engines` for
the engines that are switched **on** fleet-wide (Codex, Claude, Grok and Kimi, in that order), each with
`engine`, `label`, `enabled` (always `true`; kept for older clients) and `accounts`.
Each account exposes only `id`, `label`, `state`, `fetched_at`, `stale`, and
`windows` (`kind`, `used_percent`, `resets_at`, `limit_seconds`). Removed accounts
are excluded. Codex/Claude retain short and weekly windows; Grok retains its
current weekly/monthly window; Kimi reports its 5-hour, weekly and monthly windows
(`limit_seconds` null for the monthly ones). An engine switched off fleet-wide is omitted with
all of its accounts, so the companion and the plasmoid stop showing it without a
client release (see [Engine master switches](#engine-master-switches)).
The read makes no provider call, account-maintenance change or credential read.

KDE Plasma widgets before 1.0 read this route, as the Android app did before 1.0. Since then both
read `GET /companion/v1/accounts` (see [Companion API 2](#companion-api-2-app-10)),
where the server computes every state.


## Message delivery timing

Direct send/reply and group publication inputs accept optional `delivery_timing`
(`immediate` or `after_turn`, default `after_turn`). It is normalized into durable
message policy and idempotency checks independently of `delivery_class`.
Work requests cannot select immediate delivery. Informational immediate messages
are excluded from deferred digests; coalescing remains timing-specific.

Receipts expose `requested_delivery_timing`, `effective_delivery_timing` (nullable)
and `timing_fallback_reason`; publication eligibility is per recipient. Missing
`delivery_timing_v1` receiver capability means queued/null with
`receiver_capability_missing`, not an immediate success. An external REST client
(engine `external`) counts as capable: its poll takes immediate mail in FIFO order. This receipt describes
supported policy, not reading or actual current-turn consumption.
An agent without a session, or with only a relay's headless run (`peer_delivery`), is
reported as `effective_delivery_timing: "after_turn"` with `timing_fallback_reason:
"relay_delivery"`: the relay delivers immediate mail in FIFO order as a turn of its own.

Receiver registration negotiates `delivery_timing_v1`; busy claims use optional
`immediate_only` to select one eligible informational message without accepting
parallel work. With `source: "portal"`, `immediate_only` selects only a queued
answer (`kind:"answer"`) to the session's own question, never an instruction, and
nothing while another Portal message is on offer; the registration reports
`portal_answer_immediate_v1` when that is available (it needs `delivery_timing_v1`,
else the claim is refused with `delivery_timing_unsupported`). Exact native/receiver authorization is revalidated at commit.
Claude's separate ordered `turn_proof` activity evidence governs turn boundaries,
without replacing existing activity-progress freshness or creating SQL probes.
A claimed immediate delivery to a native receiver carries `busy_turn_hint`, a fixed
sentence saying that later immediate messages of this busy turn stay queued and that
`agent_wait` reads them. Receivers pass the delivery on whole, so it needs no wrapper
update; other deliveries, digests, relay claims and external polls never have it.
See [delivery timing](agent-messaging-timing.md) for ordering and native limits.

## Owner stream negotiation

When communicator transport is enabled, signed configs advertise
`communicator_state_protocol:1`. Delivery checks the
actual authenticated stream/native instance/binding generation, including when
old cached capability metadata omits that declaration. A detached legacy HTTP
client gains no new delivery authority. Executor-contract checks still apply.

## Quiet runtime

Read, volatile observation and durable mutation have separate execution paths.
No-op work opens no transaction and publishes no revision. Presence, contact and
unchanged provider/runner observations update RAM without receipts; genuine
identity/auth/work/usage changes persist. Quota history retains a daily baseline
and changed readings rather than a copy of every freshness timestamp.

Durable commands reserve their unique receipt before domain DML. Only an actual
duplicate or failed-prepare recovery reads the stored receipt; replays still
require current authority. RAM publication sequence and durable commit count are
independent. Commit-before-publication and uncertain-outcome fencing remain.
No schema change is required for these paths.

Queued command envelopes capture identity, callbacks and recursively immutable
payload bytes before admission. Changing caller-owned identity or payload while
queued or before commit is rejected, keeping receipts aligned with execution.
Prepared callbacks must use captured immutable inputs.

Owner stream subscriptions skip rebuilding projections when their relevant
state references and policy values have not changed. Credential, deadline and
revocation callbacks still validate current authority; this optimization never
turns a previously authorized snapshot into a reusable authorization grant.

Retention derives scope/room/session protections from current RAM, including
paused jobs, accepted/unknown work and unended native sessions. Empty eligibility
checks perform no SQL. Real bounded deletion and requested cold-history queries
remain durable operations. WebUI policies, exclusions and host overrides retain
their existing authority; they are not bypassed by cleanup.

Cold-history timestamps may contain legacy UTC representations. Their SQL
range predicates remain indexed and unchanged. Clocks conservatively schedule
noncanonical representations at the following second so text ordering cannot
immediately rearm an empty batch. Canonical millisecond `Z` deadlines remain
exact; a SQL-future candidate always produces a strictly future obligation.
This adds at most one second of representation padding, not a bound on total
batch/deletion latency. Existing eligibility and protection checks still apply.

`POST /sync/cache` accepts protocol 3 only for pure content reads. It may grant
communicator-local reuse on secure hosts with a current owner, bounded by actual
host/token expiry. Auth/admission and mutations remain live. Invalidations use
the existing push connection and scoped cache families. See [the owner runtime](control-plane-owner.md).

`/sync/cache` forwards both native MCP identity headers to the
original MCP authenticator. Native-attributed reads always require a fresh
confirmation: protocol 3 can carry that reply but `local_content` is false.
The owner advertises `cache.native_scope_protocol:1`; clients use the existing
HTTPS confirmation bridge before dispatch if an older owner cannot preserve
that scope. The two identity headers also participate in the cache key.
Agent-name translation and workflow-current discovery use owner RAM without
SQL transactions, retaining host/engine, bridge and current-binding checks.

## Current owner-mode contract

Routine HTTP request/completion logs are disabled; request errors remain logged.
The audit stream omits successful version-report and message-delivery copies
(`cron.update_reported`, `cron.update_available`, `agent_message.delivery`,
`agent_message.completed`). Canonical host/message records, authentication
changes, administrative actions and failed/ambiguous audit events remain.

Response authorization accepts ordinary extensions of an already admitted
insecure-host window. Shortening or closing the window, rotating credentials,
or changing host IP policy still invalidates pending responses.

The running API is the single owner of bounded current state and private current document content in RAM.
It hydrates once under exclusive database ownership; production also holds the
shared-storage kernel lock before bootstrap. Durable commands commit state,
receipts and required effect intents before publishing revisions. Current-state reads
and transport liveness do not poll SQL. Current Auth, Skills, AGENTS, config,
Knowledge, project/host memories and secret envelopes are loaded privately at
boot; requested history and large attachments remain explicit cold reads.
Private bytes are excluded from metadata broadcasts and charged to the existing
owner-state byte budget. See [control-plane-owner.md](control-plane-owner.md).

New connection-owned grants use authenticated session/binding/native-instance
proof. Disconnect, silence, owner restart and old timestamp expiry do not prove
execution ended or release uncertain work. Genuine authorization, retry, business
and retention deadlines still apply. Only provider-account reservations can still
be timed (`ownership_mode: timed`, kept until their expiry); a retained expiry
column does not make a connection-owned row a timed lease.

Negotiated `control_state_v1` streams deliver authenticated snapshots and deltas;
communicator WebSocket and local Unix-socket liveness replace recurring domain
polling. Pings do not renew durable leases or insecure grants. Finite mutation
routes retain their identity/idempotency contracts and revalidate authority.
Host-0 reservations belong to internal API inference tasks: bootstrap removes
only their connection-owned grants after the shared-storage lock proves the old
API drained or exited. Remote reservations and legacy timed grants survive this
cleanup. This recovery releases reservations, never replays the interrupted task.

## Communicator API level

The wrapper-to-server protocol level, independent of the cxx release number, so
that a server can say "clients below N must update now" without a release
mapping. Defined in `api/src/services/communicator-api-version.ts`:
two code constants, the current level (integer, starts at 1) and the code-default
minimum (starts at 1). An operator can raise
the minimum without a deploy through the `versions` row `communicator_min_api`
(`POST /admin/communicator/api-version`, console: **Settings → Updates**); the effective minimum is
`max(code default, stored override)` and is clamped to `api_version`, so a bad row
can never strand the fleet below an unreachable floor.

Emitted additively, as top-level integers named exactly `api_version` (current)
and `min_api` (effective minimum), on every engine alike:

- The unauthenticated `GET /versions`: part of the `VersionSnapshot`, so also in the `versions` block of `/auth`, `/sync/*` and `/cron/check`.
- The communicator control socket: the `ready` frame, and the `pong` and `heartbeat` replies, carry `api_version` and `min_api`.

```json
{ "type": "ready", "protocol": 1, "api_version": 1, "min_api": 1, "control": ["terminate"] }
```

Clients state their own level: `X-Cxx-Api: <integer>` on every wrapper and
communicator request (the header is on the tunnelled-request allow-list), and
`api_version` (integer) in the `hello` frame. `capabilities` and `heartbeat`
frames may repeat it. The value is leniently parsed: anything other than a
positive integer is "unstated" and never fails a handshake. It is diagnostics
only: the server records it per host (lowest level seen in the last 6 hours) and
per live communicator connection, in process memory, and shows tallies in
`GET /admin/communicator/api-version`. It never changes authentication or what a
request returns, and the server never rejects or blocks a client for being below
the minimum; the client self-updates (semantics in [`communicator.md`](communicator.md#api-level-and-minimum)).

## Communicator cache protocol 2

Only actually retained, future-valid OAuth resources shorten the confirmation
budget. A verified native refresh package with expired access remains inline in
the fresh authorized response and is never reused from cache. Its access expiry
does not zero the live admission proof; engine refresh ownership is unchanged.

- `POST /sync/cache` — authenticated, server-confirmed resource read. Requires communicator transport and sync enabled. Body: `protocol:2`, UUID `request_id`, original `method`, allow-listed relative `path`, original JSON `body`, allow-listed `headers`, and `known:{<JSON resource path>:<sha256>}`. Host key and client IP are pinned by the outer request; MCP bearers must belong to that host. Arbitrary paths, forwarding headers, writes and MCP tools are refused.
- Supported sources: content bootstrap, agents/config retrieval, Skill list/retrieval, selected Skill MCP/resource reads, auth retrieve and account-session acquisition. Admission and credential exchange still execute each time; their results are not memoized. Bootstrap sends a candidate once, then reads content in a separate consistent transaction. Post-dispatch failures retain `409 communicator_outcome_unknown` semantics.
- Success: standard `{status:"ok",data:{protocol,request_id,checked_at,valid_for_ms,status,headers,body,resources}}`. Each resource has `path:string[]`, `revision`, `sha256`, nullable `valid_until`, and base64 JSON `content` only when not already known. `body` contains null placeholders at those paths. Status, authorization, quota and RPC IDs remain fresh. Full resource inventories preserve deletions. Each confirmation is usable only for this request, for at most 30 seconds including transport time and less when an OAuth access expiry requires it. Unknown expiry credentials and insecure-host content are not cached.
- Fresh authorization checks use the authoritative RAM snapshot; explicitly requested cold content is read separately and authority is revalidated before delivery. The owner verifies correlation, digests and deadlines before reconstructing a reply; no stale fallback exists for new protocol-2 launches. Existing native processes continue. Signed configs select protocol 3 for reported cxx >=0.9.128, protocol 2 for >=0.9.122, and protocol 1 for older or unreported callers. See [communicator.md](communicator.md).

- `POST /host/agent-sessions/{id}/agent-messaging/digest` — bridge-authenticated original retrieval for a negotiated smart-queue digest. Body: `digest_id`, optional `after` dispatch cursor and `limit` (1–20). Returns `messages` and `next_after`; grouping is never a read receipt. See [Smart queue](smart-queue.md).

## Smart queue delivery v1

Native receivers negotiate an opt-in catch-up digest and a coordination lane
while accepted work remains held. Send/reply accept explicit `delivery_class`,
`coalesce_key`, and `related_work_id`. Read digest pages with `agent_digest_get`
and fetch any original marked `content_omitted` with `agent_message_get`.
`related_work_id` must name work previously sent to the recipient of this message
(otherwise 404 `agent_messaging_message_not_found`); name third-party
work in `content` or forward it with `agent_send` `forward_message_id` instead. Calls, conferences, task results and operator messages remain full.
Work IDs and auth/admission fences are preserved. The server flag defaults off;
see [Smart queue](smart-queue.md) for limits, canary setup and rollback.

## Automatic repository delivery

When Git Director is enabled, its managed instructions require agents to call
`git_list` before registration and `agent_list(scope:"checkout", online:true)`
before edits, without engine/name filters. Only complete coverage for the actual
checkout root with zero peers means free. Occupied or unknown checkouts use a
unique task branch and linked worktree outside the original checkout, based on
its recorded HEAD. The Director's one registration per path is not an agent count.
Registration uses the actual worktree; an occupied original registration is preserved.

Agents verify and commit task-owned changes even when alone. Shared-branch commits
and merge-back require a Director lease; direct commits report task-owned staged
paths, isolated commits report `base...head` paths. Integration requires a clean
original checkout still on its original branch. Conflicts are resolved and checked
in the task worktree. Dirty/changed targets, denial or unresolved conflicts leave
integration pending with the committed result retained. An ancestry check prevents
duplicate merges on retry and gates cleanup of only the task's own worktree/branch.
Detached HEAD always isolates and requires an operator-selected integration target.
Read-only tasks do not mutate Git. Explicit restrictions override these defaults;
push/deploy remain separately authorized. Agents execute this advisory workflow;
neither the server nor wrapper enforces filesystem operations. Existing active
sessions may retain older instructions; adopt with the next content sync/launch.

## Fleet commit preferences

- `GET /admin/git-director/commit-settings` requires an admin session and `git_director.read`; returns `{ message_style: "short" | "long", ai_attribution: boolean }` in the standard envelope. Missing or invalid stored values yield `short` / `false` without writing.
- `POST /admin/git-director/commit-settings` requires `git_director.manage` and both fields with exactly the types above; unknown fields or invalid values return 400. Stores the whole pair as JSON in `versions.git_commit_settings` (last accepted write wins), emits `settings.changed` and records/broadcasts `git_director.commit_settings_updated` with the operator's `admin_user_id`. No migration or engine-specific override.
- Managed host documents and admin previews carry a mandatory `git_commit_messages` section, with section digest and preview provenance `feature:git_commit_messages`. Short means subject only; long adds change/reason and relevant verification. Attribution adds one engine-specific `AI-Assisted-By: Codex|Claude|Grok|Kimi Code` trailer after a blank line, including with short messages. Off forbids automatic AI markers/co-authors. Git identities and commit/push authority are unchanged; explicit operator instructions take precedence.
- Preferences are independent of Director, MCP and Skills activation. Hosts adopt the changed document hash on their next sync/launch; active sessions may retain previous instructions. The explicit blank AGENTS generation mode still suppresses managed guidance. Host document rendering degrades to the defaults if settings are temporarily unavailable.

## Native launch connection reuse

Managed native command entrypoints and `cdx`/`clx`/`cgx`/`ckx` share the existing
host-authenticated `/host/agent-sessions` registration and scoped bridge receiver
lifecycle. No new launch endpoint, credential exposure or schema change is
introduced. Receiver registration still requires matching engine/protocol,
actual native identity, fresh generation and live policy; session heartbeats do
not replace native receiver evidence. Existing execution-contract-v2 acceptance,
result idempotency and fresh-start gates apply to both entrypoints.



## Grok engine contract

`engine="grok"` and `X-Engine: grok` select the third engine; `cgx` is its wrapper.
Absent hints retain the Codex compatibility default; unknown engines are rejected.
Any nonempty subset of the four engines is valid for a host. Grok model defaults,
config, runner state, auth digest, host pin, wrapper version, and instruction state
are engine-specific. Subscription credentials are modern xAI OIDC scope maps;
legacy web login and metered provider API keys are unsupported.

Ordinary `/auth` retrieve and account-session auth return an access-only Grok projection,
`canonical_generation`, `access_token_digest`, `expires_at`, and refresh state.
Reactive `refresh_if_generation` requires the exact active host/account/session;
only the centralized owner can spend a refresh token. Pending/ambiguous renewal
returns a typed error. Full native login uploads remain encrypted server-side;
runtime External projections cannot advance canonical auth. Account leases cannot
resurrect after expiry. See [complete Grok contract](interface-cgx.md).

Grok startup and doctor instead send `POST /auth` with
`{engine:"grok", command:"retrieve", metadata_only:true}`. This returns normal
host/version metadata, `account_pool:true`, `metadata_only:true`, stored
`verification_state`, nullable `canonical_generation`/`canonical_last_refresh`,
and `status:"available"|"missing"`. Stored credential metadata may also include
`access_token_digest` and `expires_at`; no credential bytes are returned.
`available` describes a stored payload, not a fresh provider validation.
`pool_verified_accounts` counts enabled accounts with a verified payload, the
candidates `/auth/sessions` would choose from; it reserves nothing. This path
does not call `ensureFresh`, contact xAI or acquire an account lease. Startup
selects and acquires its actual account grant through `/auth/sessions`; doctor
remains a metadata inspection. Normal host, engine and access checks still apply.

The independent OpenAI-shaped `/grok/v1` group serves `POST /grok/v1/chat/completions`,
`POST /grok/v1/responses`, `POST /grok/v1/completions`, `GET /grok/v1/models`, and `GET /grok/v1/models/:model`
under that prefix. `POST /grok/v1/embeddings` returns unsupported endpoint.
`/admin/grok/keys` CRUD issues engine-scoped `sk-cgx-` gateway client keys.
`/admin/api/surfaces/grok` (the switch), `/admin/grok/settings`, and `/admin/grok/models` control the
independent gateway. Model, system and text controls, client tools, JSON output and streaming (synthesized
from the finished answer) are supported; sampling, caps, stop sequences and images fail
explicitly before execution, except after a fallback (see the upstream source).
Unknown native usage is `null`; native stop reason is mapped when available.

Grok's native receiver protocol is `grok-acp-v1`; receiver readiness and delivery
are based on native session/queue evidence. Messaging supports all sixteen engine
source/target pairs. Grok quota has no synthetic percentage or capacity claim.

## Exposed API routing (any-to-any)

Generation requests accept an omitted, null or boolean `stream` flag. Other
values return `400 invalid_stream` before execution. Every backend answers
`stream: true`. On a Claude backend the text of a plain Messages or Chat
Completions turn goes out while the CLI writes it (since 2026-12-29;
`canStreamLive`, `api/src/http/stream/live.ts`). An error after the first event is
then the stream's error event, behind the text already sent; before that it keeps
its HTTP status. When the provider's connection breaks in the middle of an answer
the CLI would silently begin a new one, so such a stream ends with that error
instead of repeating itself. Thinking is never sent.
Every other stream is synthesized from the finished answer: turns with client
tools, web search, web fetch, a JSON format or stop sequences the gateway applies
itself, because the gateway may still cut, correct or repeat those answers; the
Responses and legacy completion routes; and Codex, Grok and Kimi backends.
Synthesized streams preserve the backend's reported finish
reason, including `null` when unknown, instead of inventing a clean stop.
Client disconnect and API pre-close abort in-flight execution for every backend
and surface; adapter timeouts include reading the response body. An aborted
call cannot record a successful auth verification.

The four inference gateways are **surfaces**; the engine that answers is the
surface's **backend**, chosen per surface and read per request from the owner's
current state, so a change applies without a restart.

| Surface | Base path | Wire | Keys (`openai_api_keys.engine`) | Kill switch | Backend row (default) |
|---|---|---|---|---|---|
| `openai` | `/v1` | OpenAI | `sk-cdx-` (`codex`) | `openai_api_disabled` | `api_surface_backend_openai` (`codex`) |
| `anthropic` | `/anthropic/v1` | Anthropic | `sk-ant-` (`claude`) | `claude_api_disabled` | `api_surface_backend_anthropic` (`claude`) |
| `grok` | `/grok/v1` | OpenAI | `sk-cgx-` (`grok`) | `grok_api_disabled` | `api_surface_backend_grok` (`grok`) |
| `kimi` | `/kimi/v1` | OpenAI | `sk-ckx-` (`kimi`) | `kimi_api_disabled` (default off) | `api_surface_backend_kimi` (`kimi`) |

- URL, wire shape, error envelope, key namespace and kill switch belong to the
  surface and never change with the backend; `openai_api_keys.engine` names the
  surface's key namespace, not the engine that answers. A missing or invalid
  backend row means the identity backend (migration `0038` seeds it explicitly).
- Each key may independently pin `backend_engine` to `codex`, `claude`, `grok`, or
  `kimi`. NULL keeps endpoint-default routing. Resolve the effective backend
  once per authenticated request and use it for availability, models and execution;
  a disabled endpoint default does not block keys assigned to an enabled engine.
- Key creation on `/admin/openai/keys`, `/admin/claude/keys` and
  `/admin/grok/keys` and `/admin/kimi/keys` accept optional `backend_engine`
  alongside `name` and `expires_at`. Omission keeps the surface's default routing;
  explicit invalid values (including NULL) return 400, and fleet-disabled engines
  return `409 engine_disabled`. Creation and list records include nullable
  `backend_engine`; the legacy `engine` field remains the key namespace. The
  console's New key dialog sends no route field for "Follow the API" (the default
  choice, unless nobody answers that API); an engine sends `source:"emulated"` with `backend_engine`, a provider
  answer `source:"upstream"` with its `fallback`, `provider_key_id` and fallback engine.
  A key with only `backend_engine` (older console keys, API callers) stays valid: it
  keeps its engine and follows the surface's source.
  Creation also accepts an optional `source` (`emulated`|`upstream`; omitted or
  null follows the surface default, anything else is `400 invalid_request`)
  and an optional `fallback` (`emulated`|`credit_drain`|null; non-null requires
  `source:"upstream"`, otherwise `400 invalid_request` with `param:"fallback"`),
  and an optional `provider_key_id` (a provider key id or null; non-null requires
  `source:"upstream"`, see the PATCH below), and records carry nullable `source`,
  `fallback` and `provider_key_id` (see the upstream source section below).
- `PATCH /admin/openai/keys/{id}`, `PATCH /admin/claude/keys/{id}`,
  `PATCH /admin/grok/keys/{id}` and `PATCH /admin/kimi/keys/{id}` (`keys.manage`)
  edit a key in place with `{name?, backend_engine?: "codex"|"claude"|"grok"|"kimi"|null,
  source?: "emulated"|"upstream"|null, fallback?: "emulated"|"credit_drain"|null,
  provider_key_id?: number|null}` (at least one field) and returns the record. Unlike creation, `null` is accepted for
  `backend_engine`, `source` and `fallback` and means "follow the API default"
  (no fallback for `fallback`). An omitted `fallback` is kept while it stays valid
  for the resulting `source` and cleared otherwise; an explicit `fallback` beside
  any source but `upstream` is `400 invalid_request` (`param:"fallback"`).
  Choosing `credit_drain` needs an OpenAI or Anthropic surface (`400 credit_not_supported`)
  and a usable provider key with a monthly credit (`409 provider_key_no_credit`); on
  creation as well.
  `provider_key_id` follows the same rule (`param:"provider_key_id"`): it pins
  the provider key the key's own provider answer starts with. A new pin must
  name a key of the API's own provider (`400 invalid_request` otherwise) that is
  active and not rejected (`409 provider_key_not_usable`). Routing
  a key onto a fleet-disabled `backend_engine` is `409 engine_disabled`; keeping
  or clearing such a pin is allowed. An id from another surface's namespace is
  `404 not_found`. A change writes the audit row `<surface>.key.update`
  `{key_id, changes:{<field>:{from,to}}}` (fields `name`, `backend_engine`,
  `source`, `fallback`, `provider_key_id`) and the WS event `apikey.updated {id, engine, fields}`; an
  edit that changes nothing writes neither. A changed route also ends the key's
  open responses (the request principal is revalidated on every chunk).
- Validation and responses: all four key surfaces (`/admin/{openai,claude,grok,kimi}/keys`) share one implementation (`api/src/routes/admin/keys/gateway-keys.ts`). `name` is a required non-blank string of at most 255 characters; `expires_at` is optional (`null` or blank means never), otherwise RFC3339; toggle needs a boolean `active` (`true`/`false`, `1`/`0` and their strings are accepted); `:id` must be a positive integer. Any violation, or a body that is not a JSON object, is `400 invalid_request`; an id from another surface's namespace is `404 not_found`. Records carry the same fields on every surface (`admin_user_id` included). Toggle returns `{id, active, message}`, delete `{id, message}`; each mutation writes a `<surface>.key.create|update|toggle|delete` audit row and an `apikey.*` WS event.
- The backend supplies the credential snapshot, the runner `engine`, the
  capability table and the model catalog. Each engine's backend exists once per
  API process, so Grok and Kimi each share their central refresher across surfaces.
- Account choice (`server-account-lease.ts`): every emulated request
  leases one account from the backend engine's pool (an internal host-0
  reservation) under the same rules as a host launch: policy, ceiling,
  `quota_limit_percent`, quota reserve, exhaustion and balancing. The lease
  ends with the runner exec on every path (success, failure, timeout, client
  abort). An account that cannot serve right now is skipped and the pool asked
  again: its quota reserve, `quota_hard_fail` over its reserve-lowered limit,
  no verified credential, expired Codex/Claude access (the server never
  refreshes those), or a Grok/Kimi login to renew. Grok and Kimi take the
  account's access-only projection from their owner (`ensureFresh` with the
  account). Only when no account is left does the request fail, with the last
  refusal (429 `quota_reserve`, 503 `quota_exhausted`) or 503
  `account_unavailable`. The pool's own refusal 429 `quota_emulation_limit`
  (opt-in quota emulation, off by default) also applies. The limits are the
  hosts' limits (`quota-limits.ts`): without stored values a hard stop at 95 %, and an
  account with an unlimited quota policy is never stopped. Grok has no short or
  weekly reading in this check, so its limit only steers the choice of account.
  An engine without any leasable account keeps the canonical head, under the
  same limit. The same choice serves Chatty, AI assist drafts and the
  server's Claude judge (Git Director).
- Controls follow the backend: a control it cannot honour fails with
  `400 unsupported_generation_control` before credentials are read. On the
  Anthropic wire, Codex receives `system` as a leading `system:` transcript line
  and Grok/Kimi do not receive the protocol-mandatory `max_tokens` (accepted,
  unenforced); Grok and Kimi refuse images and sampling controls on every
  surface. Usage and stop reasons are translated into the surface's vocabulary
  (Codex reports no tokens: zeros, or `null` where the OpenAI wire already used it).
- Models: `/models` lists the backend's catalog in the surface's shape. A
  generation request whose `model` is empty, or belongs to the surface's native
  family (`gpt-*`/`o*`/`codex-*` on `/v1`, `claude-*` on `/anthropic/v1`,
  `grok-*` on `/grok/v1`, `k3*`/`kimi-*` on `/kimi/v1`) but is not served by a foreign backend, runs on the
  backend's default model and reports it in the response `model` field. Other
  unknown ids, admin-disabled models and single-model lookups stay strict.
- `GET /admin/api/surfaces` (`settings.read`) →
  `{surfaces:[{surface,label,base_path,wire,backend,identity_backend,disabled,key_count,source,fallback,provider_key_id,provider,provider_engine,provider_label,provider_keys:{active,usable}}],
  backends:[{engine,label}]}`; `key_count` counts gateway keys in use (enabled, not expired). `source` is
  the surface default (`emulated`|`upstream`), `fallback` the default fallback
  (`emulated` or `credit_drain`, only beside `source:"upstream"`; otherwise null), `provider_key_id`
  the provider key the surface's `upstream` default starts with (null: any key
  in failover order, and always null beside `emulated`), `provider` its fixed upstream
  provider (`openai`|`anthropic`|`xai`|`moonshot`), `provider_engine` the fleet
  engine whose master switch gates that provider, and `provider_keys` counts that
  provider's stored keys that are `active`, and `active` and not `invalid`
  (`usable`, the forward's candidates).
- `POST /admin/api/surfaces/{surface}` (`settings.manage`) with
  `{backend?: "codex"|"claude"|"grok"|"kimi", disabled?: boolean}` (at least one) returns
  the updated row. Backend changes are audited as `admin.api.surface_backend`
  `{surface, backend, previous}`; `disabled` writes the surface's kill-switch flag
  under its legacy audit action. Unknown surfaces or engines return `422`.
  Routing a surface onto a backend that is switched off fleet-wide returns
  `409 engine_disabled` (`scope:"fleet"`); leaving it where it is stays allowed.

### Upstream source (provider API keys)

Besides its backend, every surface has a **source**. `emulated` (the default)
is everything above: a subscription backend answers through the runner.
`upstream` forwards the request 1:1 to the surface's fixed provider with a real
provider API key stored server-side in `provider_api_keys` (see
`docs/interface-db.md`); the backend row is then not consulted.

| Surface | Provider | Default base URL | Provider auth | Engine master switch |
|---|---|---|---|---|
| `openai` (`/v1`) | `openai` (OpenAI) | `https://api.openai.com/v1` | `Authorization: Bearer` | `codex` |
| `anthropic` (`/anthropic/v1`) | `anthropic` (Anthropic) | `https://api.anthropic.com/v1` | `x-api-key` (+ `anthropic-version`, default `2023-06-01`) | `claude` |
| `grok` (`/grok/v1`) | `xai` (xAI) | `https://api.x.ai/v1` | `Authorization: Bearer` | `grok` |
| `kimi` (`/kimi/v1`) | `moonshot` (Moonshot AI) | `https://api.moonshot.ai/v1` | `Authorization: Bearer` | `kimi` |

- **Selection.** The surface default is the versions row
  `api_surface_source_<surface>`: exactly `upstream`, anything else (or missing)
  is `emulated`. A gateway key may pin `openai_api_keys.source`
  (`emulated`|`upstream`; NULL follows the surface default; any other stored value
  is `503 backend_unavailable`). The source is resolved once per authenticated
  request from the owner's current state. Order on every route: surface kill
  switch → gateway key → source (with its fallback) → for `upstream`, the
  provider's fleet engine master switch (`503 api_disabled`,
  `extra.reason:"provider_engine_disabled"`, `extra.engine`) → key candidates →
  forward.
- **Fallback.** An `upstream` route may fall back to the subscription, in one of
  two modes: `emulated` ("Provider API key, then subscription": every provider key
  first) or `credit_drain` ("Monthly credit, then subscription", see
  *Draining the monthly credit* below). A key with NULL `source`
  takes both the source and the fallback from the surface defaults
  (`api_surface_source_<surface>`, `api_surface_fallback_<surface>`:
  `emulated` or `credit_drain`, anything else or missing is none, and it only applies
  beside an `upstream` default); its own `fallback` is ignored. A key with a
  pinned `source` uses its own `openai_api_keys.fallback` (NULL = none) and ignores
  the surface fallback. An unknown stored fallback is none. The fallback answers only when the forward provably
  sent nothing a provider acted on, and only when the route's emulated handler
  would take the request (the backend engine is on, the runner adapter is wired,
  the model resolves as below, the request's tools are ones the emulated path runs
  (see [Client tools](#client-tools-on-the-emulated-source-gateway-tool-protocol) and
  [Web search](#web-search-web_search-server-tool)), it refers to no state the
  provider keeps (`previous_response_id`, `conversation`, a stored `prompt`, an
  `item_reference`), it holds no image for a Grok or Kimi backend,
  a supported or missing `anthropic-version`, with its body rules).
  While that readiness check fails, the forward runs exactly as without a
  fallback, so the provider's last 401/403/429 passes through unchanged.
  Fallback-capable routes: `chat/completions`, `completions`, `responses`,
  `models`, `models/{id}` on the OpenAI-wire surfaces and `messages`,
  `messages/count_tokens`, `complete`, `completions`, `responses`, `models`,
  `models/{model_id}` on `/anthropic/v1`; never `embeddings` or a catch-all path.

  | Upstream outcome | Without fallback | With fallback |
  |---|---|---|
  | Provider engine switched off | `503 api_disabled` | emulated, reason `provider_engine_disabled` |
  | Upstream forward not wired | `503 backend_unavailable` | emulated, reason `upstream_unavailable` |
  | No candidate key | `503 upstream_unconfigured` | emulated, reason `upstream_unconfigured` |
  | `credit_drain` and no monthly credit left | — | emulated, reason `credit_used_up`; `402 credit_used_up` where the emulated route would refuse |
  | Every candidate cooling down | tried anyway, in cooldown order | emulated without asking them, reason `upstream_cooling` |
  | No candidate could connect | `502 upstream_unreachable` | emulated, reason `upstream_unreachable` |
  | Last key answered 401/403/429 | passed through | recorded on the key as usual, then emulated, reason `upstream_refused` |
  | No response headers in time | `504 upstream_timeout` | same, no fallback |
  | Connection lost after sending | `502 upstream_connection_lost` | same, no fallback |
  | Any other provider status (2xx, 4xx, 5xx, 529) | passed through | same, no fallback |
  | Surface kill switch, `api_disabled`, invalid gateway key | refused before the source | same, no fallback |

  A response the fallback answered carries `x-gateway-source: emulated` and
  `x-gateway-fallback: <reason>` (CORS exposes both); no other response carries
  either, so an upstream answer stays 1:1. The request then runs the emulated
  route as usual (backend engine check, controls, model catalog) and logs
  `gateway fallback {surface, key_id, reason}`. Model ids: after a fallback the
  emulated backend resolves the provider's ids leniently — an id its catalog
  serves (or upgrades as a legacy alias) runs as that model, any other id of the
  surface's native family (`gpt-*`/`chatgpt-*`/`codex-*`/`o<digit>*` on `/v1`,
  `claude-*` on `/anthropic/v1`, `grok-*`, `k3*`/`kimi-*`) runs on the backend
  default; other ids, admin-disabled models and single-model lookups stay strict.
  The response `model` field names the model that ran. A fallen-back response is
  not bound to the provider path's authority (provider engine, source default);
  like every emulated answer it is bound to the gateway key and the global API
  kill switch. Once a request has fallen back, the emulated route's own errors
  (no canonical credential, a runner failure) are the answer, with the
  `x-gateway-*` headers; the provider's refusal is not replayed.
  Generation controls after a fallback: the request was valid for the provider's
  API, so it is not refused for a control the CLI lacks. `temperature`, `top_p`
  and `top_k` (on Grok and Kimi also the token limit) are left out and named in
  `x-gateway-ignored` (`temperature, top_p`; CORS exposes it). Stop sequences are
  applied by the gateway: the answer is cut at the first one (`finish_reason: "stop"`;
  Messages: `stop_reason: "stop_sequence"`), and tool calls after it are dropped.
  Tools of a Messages request follow the same idea: what only helps the answer
  along is left out and named in the same header. That is the server tools
  `code_execution_*` and `tool_search_tool_*` (unless `tool_choice` names one), the
  custom tool fields `defer_loading` and `allowed_callers`, a `web_search` option the
  CLI lacks (`user_location`, `allowed_callers` without `direct`, `max_uses` above 50,
  a forced or non-parallel search), and `web_search` itself beside custom tools with
  `tool_choice: any`. Tools the client runs itself (`bash_*`, `text_editor_*`,
  `computer_*`, MCP) are never left out: that request is refused.
  A missing `anthropic-version` gets the forward's default.
  A direct subscription request with such a control stays
  `400 unsupported_generation_control`.
- **Refused app keys.** When this server itself refuses a request of a gateway key
  (402, any 5xx of its own, or a 4xx after a fallback, also inside a begun stream),
  the key row of `GET /admin/openai/keys` (and its Claude, Grok and Kimi twins) carries
  `refusal: {at, code, message}`, otherwise null. An answer of the provider, a
  client that left, a restart and the client's own 4xx do not count. It goes away
  when a request of the same kind (route and tool types) is answered, or after a
  day; a plain connection test does not clear the refusal of a request with
  tools. Stored in `openai_api_keys.last_refusal`; a change publishes
  `apikey.updated`. API keys and the Overview show it in red.
- **App keys agents ask for.** See [App keys agents ask for](#app-keys-agents-ask-for).
- **Draining the monthly credit (`credit_drain`).** Only keys with monthly credit
  left ([Monthly API credit](#monthly-api-credit)) are candidates, soonest reset
  first. A key without a credit or with a used-up one is never asked, not even as a
  last resort, and the pinned and the preferred key only lead while they are
  candidates. Used up means whatever comes first: this server's estimate reaches
  the credit, or the provider refuses the key for it. Then the subscription
  answers (reason `credit_used_up`), until a new cycle, a correction or the
  renewal probe gives a key credit again. While credit is left the table above
  applies: a rate limit, for example, also goes to the subscription.
  The rule covers every route. One the subscription cannot answer (embeddings, a
  catch-all path such as files, batches or audio, an unsupported tool) spends
  credit while there is some and is then `402 credit_used_up`, whose message names
  the renewal and why the subscription cannot answer. SDKs do not retry a 402. On
  the wire its type is `insufficient_quota` (OpenAI) or `billing_error` (Anthropic).
  Limits: the estimate is priced when an answer ends, so requests already running
  can overshoot the credit a little; and it does not see batches, audio or use
  outside this gateway, where only the provider's refusal ends the spending. Turn
  off automatic reload at the provider to rule out extra cost.
  `key_order` and `current_key_id` of `GET /admin/provider-keys` list the normal
  order of all usable keys; the console filters them for this mode.
- **Paths.** Under `upstream` the routes listed for each surface forward as well
  as every other path below the base path: `GET /v1/*`, `POST /v1/*`,
  `PUT /v1/*`, `PATCH /v1/*`, `DELETE /v1/*`, `GET /anthropic/v1/*`,
  `POST /anthropic/v1/*`, `PUT /anthropic/v1/*`, `PATCH /anthropic/v1/*`,
  `DELETE /anthropic/v1/*`, `GET /grok/v1/*`, `POST /grok/v1/*`,
  `PUT /grok/v1/*`, `PATCH /grok/v1/*`, `DELETE /grok/v1/*`, `GET /kimi/v1/*`,
  `POST /kimi/v1/*`, `PUT /kimi/v1/*`, `PATCH /kimi/v1/*`, `DELETE /kimi/v1/*`
  (HEAD follows GET). The remainder after the base path and the raw query go to
  `{base_url}{remainder}` verbatim; a segment that decodes to `.`/`..` or
  contains an encoded `/` or `\`, a segment that does not decode, or a backslash
  is `400 invalid_request`. On an `emulated` request these catch-alls
  answer `404 not_found`. Without a credential header they answer 404
  without authenticating; a request that carries `authorization`/`x-api-key`, or
  any request while the surface defaults to `upstream`, must present a valid
  gateway key (`401` otherwise), because the key may pin `upstream`.
- **Bodies.** On the known routes the exact JSON/text bytes are forwarded (the
  route keeps its content types and the 32 MiB limit). Catch-alls run no body
  parser, so multipart, binary and any content type stream through. Bodies up to
  `GATEWAY_UPSTREAM_REPLAY_BYTES` (8 MiB) are buffered and replayed on failover;
  larger ones stream to one key only, capped at `GATEWAY_UPSTREAM_MAX_UPLOAD_BYTES`
  (512 MiB, `413 payload_too_large`).
- **Headers.** To the provider only `accept`, `accept-encoding`, `content-type`,
  `user-agent`, `idempotency-key`, `x-client-request-id`, `x-stainless-*`, plus
  `anthropic-version`/`anthropic-beta` (Anthropic) or `openai-beta` (others), and
  the provider key. The client's `authorization`/`x-api-key`, cookies,
  `openai-organization`/`openai-project` and hop-by-hop/proxy headers are dropped.
  To the client only `content-*`, `cache-control`, `etag`, `last-modified`,
  `retry-after(-ms)`, `x-should-retry`, `request-id`, `x-request-id`,
  `openai-processing-ms`, `openai-version`, `x-ratelimit-*` and
  `anthropic-ratelimit-*` pass, over this gateway's own headers (CORS); the
  provider's request id replaces ours, which moves to `x-gateway-request-id`.
  CORS exposes `x-gateway-request-id`, `retry-after(-ms)`, `x-should-retry` and
  the documented `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` and
  `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}`
  names to browser callers. Account-revealing headers (`openai-organization`, `openai-project`, `set-cookie`,
  server/CDN identification) are stripped.
- **Response.** Status and body bytes are the provider's, unchanged and
  undecompressed; redirects are not followed. Provider error bodies keep the
  provider's own shape, not this gateway's envelope. No body is logged; a key
  keeps `last_used_at` and `last_error_at/status/reason`, and a key with a
  monthly credit also its estimated spend (see *Monthly API credit* below).
- **Keys and failover.** Candidates are the provider's `active` keys that are
  not `verification_state=invalid`, in three tiers: (1) keys with monthly credit
  left, soonest next reset first, then `sort_order`, then id, so the credit that
  lapses first is used up first; (2) keys without a credit, sticky round robin
  as below; (3) keys whose credit is used up, by this server's estimate or
  because the provider refused for it this cycle, in `sort_order` (still a
  fallback, so a wrong estimate never locks a working key out). Keys cooling
  down then move last. Without any credit configured the order is exactly the
  sticky round robin. The provider's **preferred key**, chosen by an admin
  (`versions` row `provider_key_preferred_<provider>`, any usable key, with or
  without a credit), goes ahead of the three tiers while its credit is not used
  up; once it is (by the estimate or the provider's refusal), it stays in its
  tier and the normal order applies by itself, and after the credit renews (a
  new cycle, a correction or a renewal the probe or traffic sees) it leads again;
  the choice stays until an admin clears it or the key is deleted. A paused or
  invalid preferred key is no candidate and changes nothing; a cooling one moves
  last like any other. A preferred key without a credit has no used-up state, so
  it leads whenever it is not cooling; a provider refusal only cools it. A **pinned key** goes first, ahead of the preferred key and the credit tiers:
  the route's `provider_key_id` (the gateway key's own beside its own `upstream`
  source, otherwise the surface's `api_surface_provider_key_<surface>`). It is a
  start, not a limit: on failure the order continues with the remaining keys as
  above, a cooling pinned key still moves last, and a pinned key that is no
  longer a candidate (paused, invalid, deleted) is skipped. A pinned request
  never moves the current key, so one pinned API or gateway key does not
  reorder the rest of the provider's traffic. In tier 2 keys are ordered by
  `sort_order`, then id, and rotated so the provider's **current key** comes
  first, followed by the keys after it, wrapping around to the top. The current key is the `versions` row
  `provider_key_current_<provider>` (a key id); while it is missing or names a key
  that is no longer a candidate (deleted, paused, invalid), the order starts at
  the top of the tier. A key of tier 2 whose answer is committed becomes the current key, so the
  gateway stays on a key that took over until that key fails in turn; a key that
  recovers is not switched back to. The switch is written in the background
  (system principal, audit `provider_key.current` with `reason:"failover"`) and
  only while the stored value still equals the one the request started with, so a
  slow request cannot move it back. A passed-through 401/403/429 of the last
  candidate leaves it unchanged. Before the first byte reaches the client a failure to connect,
  `401`, `403`, `429` or the provider's refusal of a used-up credit moves to the
  next key; the last key's answer is passed through, byte for byte. The credit
  refusal is recognised by reading at most 64 KiB of an Anthropic 4xx error body
  (not 401/404/429) for "credit balance is too low"; the text is never stored or
  returned; OpenAI's refusal is a 429 whose error code is `insufficient_quota`. The key gets `last_error_reason` `credit_exhausted (HTTP …)`, a
  300 s cooldown and, with a credit configured, `credit.provider_refused_at` for
  the rest of the cycle. Anthropic documents the message but not the status
  (observed as HTTP 400). Only a failure to open the connection (refused, DNS, TLS, blocked
  address, connect timeout) counts as a connection failure; any later transport
  error (reset, close, unparsable answer) may follow a request the provider
  already acted on and is never repeated on another key. A `429` cools the key for
  `retry-after-ms`/`retry-after` (1–300 s, default 30 s). A `401` cools it 60 s
  and starts a background re-verification; only that verification marks the
  key `invalid` (audit `provider_key.invalidated`, rules under `verify` below),
  because restricted keys answer `401` for a missing scope. Every other status,
  5xx and xAI's `400` for a wrong key included, is committed.
- **Errors before the commit.** `503 upstream_unconfigured` (no candidate key),
  `502 upstream_unreachable` (every candidate failed to connect; `extra.reason:
  "timeout"` when one timed out), `502 upstream_connection_lost` (a transport
  error after the connection was open), `504 upstream_timeout` (no response headers
  within `GATEWAY_UPSTREAM_HEADERS_TIMEOUT`), `503 backend_unavailable` (the
  upstream forward is not wired on this server), all in the surface's envelope.
  After the commit an error or a revoked authority (gateway key, kill switch,
  engine switch, or the surface default leaving `upstream` for an unpinned
  request) closes the connection.
- **Network policy.** A key's optional `base_url` replaces the provider default:
  `https` only (`http` only for a host in `GATEWAY_UPSTREAM_PRIVATE_HOSTS`), no
  userinfo, query or fragment, at most 512 characters, never this server's own
  `PUBLIC_BASE_URL`/`CONNECTOR_PUBLIC_BASE_URL`/`ADMIN_WS_PUBLIC_URL` host.
  Every resolved address of every connection, the verification call included,
  is checked: loopback, RFC1918, link-local, CGNAT, ULA, multicast, reserved,
  documentation and IPv4-mapped/translated ranges are refused unless the host is
  listed in `GATEWAY_UPSTREAM_PRIVATE_HOSTS`. Timeouts:
  `GATEWAY_UPSTREAM_CONNECT_TIMEOUT` (10 s), `GATEWAY_UPSTREAM_HEADERS_TIMEOUT`
  (900 s), `GATEWAY_UPSTREAM_BODY_IDLE_TIMEOUT` (300 s between body chunks).

#### App keys agents ask for

An agent that builds a tool asks for a gateway key with the MCP tool `api_key_request`
(`api` = `openai|anthropic|grok|kimi`, `name`, `purpose`, `request_id`, optional `secret_slug`,
default `api-key.<name>`, and `expires_at`). Nothing is issued until an operator answers. The
caller is the bound agent session, or its host without one; the same `request_id` returns the
same request. Refused at once: the secrets module is off (`secrets_disabled`), the slug is taken
(`secret_slug_taken`) or outside the host's secret scope, or five requests of that agent wait
(`api_key_requests_full`). Unanswered after seven days it reads `expired`.

- **The answer.** `GET /admin/api-key-requests` (`auth.read_metadata`) lists what waits.
  `POST /admin/api-key-requests/:id/approve` (`keys.manage`) takes the fields of
  `POST /admin/openai/keys`, each optional: an omitted `name` or `expires_at` keeps what was asked
  for, an omitted route follows the API. `POST /admin/api-key-requests/:id/deny` takes an optional
  `reason`, which the agent reads. Neither response carries the key. A second answer is
  `409 api_key_request_decided`, a late one `409 api_key_request_expired`.
- **On the phone.** The request is also one question with the buttons Erlauben and Ablehnen in the
  agent's portal conversation, with a push. The server writes it and quotes the agent's words; its
  prompt id is never told to the agent. It allows exactly what was asked for and needs `keys.manage`.
  Any other text goes to the agent as a message and the request keeps waiting in the console. If the
  agent already waits on another question, or the portal is off, only the console has it. An answer
  in the console closes the question.
- **The key.** Key, fleet secret and decision commit together or not at all. The secret belongs to the
  operator (`source_host_id` NULL), so no agent can overwrite it, and every host whose secret scope
  allows it can read it. Deleting the key deletes the secret too, unless its value was replaced since.
- **What the agent learns.** An `APIKEY/1` notice and `api_key_request_status` give the status, the
  slug, `base_url`, `models_url` and for Anthropic `sdk_base_url` (its SDKs append `/v1`). Who answers
  the key (`backend_engine`, `source`, `fallback`, `provider_key_id`) is the operator's business and
  appears in no text an agent reads (operator decision 2026-12-29).

Stored in `api_key_requests`; changes publish `api_key_request.changed` and are audited as
`api_key_request.created|approved|denied`. All four engines behave the same.

#### Provider API key admin

Admin session routes (`api/src/routes/admin/provider-keys/index.ts`). A key
value is write-only: no response, audit row, log line, owner mutation payload
or WS event carries the key, its hash or its envelope.

A provider key record (`ProviderKey`) is
`{id, provider, label, key_hint, base_url, effective_base_url, sort_order,
state, verification_state, verification_reason, verification_checked_at,
last_used_at, last_error_at, last_error_status, last_error_reason,
credit_supported, credit, created_by_admin_user_id, created_at, updated_at}`. `key_hint` is the key's
type prefix and last four characters (`sk-proj-…a1b2`). `base_url` is null for
the provider default, which `effective_base_url` then shows. `state` is
`active|paused`, `verification_state` is `unverified|valid|invalid|error`, and
both reasons are `<reason> (HTTP <status>)` from a fixed vocabulary, never a
provider body. `credit_supported` is true for OpenAI and Anthropic keys.
`credit` is null without a monthly credit, otherwise
`{amount_cents, reset_day, period_start, next_reset_at, spent_cents,
remaining_cents, exhausted, provider_refused_at, unmetered_requests,
unpriced_model, adjusted_at, metered_from, fully_metered,
refused_estimate_cents, estimate_error_percent, renewed_at}` (see *Monthly API
credit*).

- `GET /admin/provider-keys` (`auth.read_metadata`) →
  `{providers:[{provider, label, engine, engine_enabled, default_base_url,
  surface, base_path, source, fallback, counts:{total, active, usable},
  credit_supported, key_order, current_key_id, preferred_key_id,
  preferred_leads}], keys:[ProviderKey &
  {pinned_by:{surface, gateway_keys}}]}`. `source` and `fallback` are the
  provider's surface defaults (see `GET /admin/api/surfaces`). `pinned_by` says
  where a key goes first: `surface` is true while the surface's `upstream`
  default pins it, `gateway_keys` counts the gateway keys whose own `upstream`
  source pins it.
  There is one provider row per provider, in surface order. Keys are sorted by
  provider, then `sort_order`. `key_order` lists the provider's usable key ids
  in the order the next request tries them, ignoring cooldowns (the three tiers
  above); `current_key_id` is its first entry, null without a usable key.
  `preferred_key_id` is the provider's preferred key (null without one, or when
  the stored id names no key of that provider); `preferred_leads` is true while
  it is the first entry of `key_order`, false while its credit is used up or it
  is paused or rejected.
- `POST /admin/provider-keys` (`keys.manage`) with
  `{provider: "openai"|"anthropic"|"xai"|"moonshot", label, key, base_url?,
  credit_cents?, credit_reset_day?}` →
  `ProviderKey`. The new key is `active` and `unverified`, and goes last in
  the failover order. The label is required (at most 255 characters). The key
  must be 16–1024 characters without whitespace. Errors: `400 invalid_request`
  (`param` names the field); `400 gateway_key_not_allowed` when the key is one
  of this orchestrator's own gateway keys (by shape or by stored hash);
  `400 invalid_base_url`; `409 provider_key_duplicate` when the same key is
  already stored for this provider; `409 engine_disabled` while the
  provider's engine is suspended fleet-wide. A credit needs both
  `credit_cents` (whole US cents, 1–100 000 000) and `credit_reset_day`
  (1–31); `400 invalid_request` names the missing or invalid one, and
  `400 credit_not_supported` refuses a credit on an xAI or Moonshot key.
- `PATCH /admin/provider-keys/{id}` (`keys.manage`) with at least one of
  `{label, key, base_url, credit_cents, credit_reset_day}` → `ProviderKey`.
  Send `base_url` as null or `""` to return to the provider default. Changing
  the key or the base URL resets verification to `unverified`.
  `credit_cents: null` removes the credit and its cycle. A first credit needs
  `credit_reset_day` too and starts a fresh cycle; a new reset day moves the
  cycle and keeps what was spent in it; a new amount alone keeps the cycle. Rotating the key (`key` present) is
  `409 engine_disabled` while the provider's engine is suspended; label and
  base URL changes, state, order and delete always work. An unknown id is
  `404 provider_key_not_found`.
- `POST /admin/provider-keys/{id}/state` (`keys.manage`) with
  `{state: "active"|"paused"}` → `ProviderKey`. A paused key is never a
  candidate.
- `POST /admin/provider-keys/{id}/verify` (`keys.manage`) → `ProviderKey`
  after calling `GET {effective_base_url}/models` with the key through the
  forward's guarded agent (10 s). 2xx is `valid`. 401/403 is `invalid` (no
  longer a candidate), unless the answer says the key authenticated but lacks a
  scope or permission (OpenAI "Missing scopes"/"insufficient permissions",
  Anthropic `permission_error`): then it stays `valid` with reason
  `restricted (HTTP 401|403)`. xAI's `400` for an incorrect key is `invalid`.
  Anything else, including a refused address or a timeout, is `error`. Only the
  first 16 KiB of an error answer are read to decide this; none of it is
  stored or returned. A result that arrives after the key or base URL changed
  is discarded. A suspended provider engine is `409 engine_disabled` with no
  provider call; an unknown id is `404 provider_key_not_found`.
- `POST /admin/provider-keys/order` (`keys.manage`) with
  `{provider, ids:[id, …]}`, listing every key of that provider exactly once →
  `{keys:[ProviderKey]}` (that provider's keys, in the new order). A
  different set of ids is `409 provider_key_order_mismatch`.
- `POST /admin/provider-keys/{id}/current` (`keys.manage`, empty body) →
  `{provider, current_key_id}`: makes the key its provider's current key, so the
  next request starts with it after any key with credit left (audit `provider_key.current` with
  `reason:"admin"`, WS `provider_key.changed` with `action:"current"`). A paused
  or invalid key is `409 provider_key_not_usable`; a key with a monthly credit
  is `409 provider_key_credit_ordered` (it is used in reset order); an unknown id is
  `404 provider_key_not_found`. It makes no provider call and works while the
  provider's engine is suspended. Reordering keeps the current key.
- `POST /admin/provider-keys/preferred` (`keys.manage`) with
  `{provider, key_id: number|null}` → `{provider, preferred_key_id}`: chooses
  the provider's preferred key (see *Keys and failover*), any usable key with or
  without a credit, or clears it with `null`. It writes
  `provider_key_preferred_<provider>` (an id or `none`), the audit row
  `provider_key.preferred {provider, key_id, previous_key_id}` and WS
  `provider_key.changed` with `action:"preferred"` (`id` is the new key or
  null); choosing the stored key again changes nothing. A paused or invalid key
  is `409 provider_key_not_usable`, an unknown key or one of another provider
  `404 provider_key_not_found`, a missing or malformed `key_id` or an unknown
  provider `400 invalid_request`. No provider call; works while the provider's
  engine is suspended. It does not move the current key.
- `POST /admin/provider-keys/{id}/credit` (`keys.manage`) with exactly one of
  `{spent_cents}` or `{remaining_cents}` (whole cents, 0–100 000 000) →
  `ProviderKey`: replaces this cycle's estimate with a reading from the
  provider console or usage outside this gateway. It clears
  `unmetered_requests`, `unpriced_model` and `provider_refused_at`, drops spend
  still buffered from before, sets `adjusted_at`, and is audited as
  `provider_key.credit_adjusted {key_id, provider, period_start,
  previous_spent_micros, spent_micros}` (WS action `credit`). A key without a
  credit is `409 provider_key_no_credit`; both or neither field is
  `400 invalid_request`. No provider call; works while the engine is suspended.
- `DELETE /admin/provider-keys/{id}` (`keys.manage`) → `{id, message}`. It
  clears every pin on the key in the same change (the surface's
  `api_surface_provider_key_<surface>` becomes `none`, gateway keys get
  `provider_key_id: null`), so those routes use any key in failover order again,
  and a preference for it (`provider_key_preferred_<provider>` becomes `none`).
- `POST /admin/api/surfaces/{surface}/source` (`keys.manage`) with
  `{source: "emulated"|"upstream", fallback?: "emulated"|"credit_drain"|null,
  provider_key_id?: number|null}` → the surface's
  `GET /admin/api/surfaces` row. Valid defaults are `emulated`, `upstream` and
  `upstream` with either fallback; `credit_drain` needs OpenAI or Anthropic
  (`400 credit_not_supported`) and a usable key with a monthly credit
  (`409 provider_key_no_credit`, checked when the mode is chosen); a fallback beside `emulated` (or any other
  value) is `400 invalid_request` (`param:"fallback"`). An omitted `fallback`
  keeps the stored one while the new source is `upstream` and clears it
  otherwise. `provider_key_id` pins the key the `upstream` default starts with
  (null: any key); non-null beside `emulated` is `400 invalid_request`
  (`param:"provider_key_id"`), an omitted one is kept while the source stays
  `upstream` and cleared otherwise, and a new pin must name an active, not
  rejected key of the surface's provider (`400 invalid_request` for an unknown
  or foreign id, `409 provider_key_not_usable` for a paused or rejected one).
  Switching to `upstream` needs the provider's engine on fleet-wide
  (`409 engine_disabled`) and at least one usable key
  (`409 provider_key_missing`). Switching back to `emulated` is always
  allowed. A change writes `api_surface_source_<surface>`,
  `api_surface_fallback_<surface>` (`emulated`, `credit_drain` or `none`) and
  `api_surface_provider_key_<surface>` (an id or `none`) as needed, the audit row
  `admin.api.surface_source {surface, source, previous, fallback, previous_fallback,
  provider_key_id, previous_provider_key_id}`
  and the `settings.changed` event.
- Audit (`admin_events`): `provider_key.created {key_id, provider, label,
  credit_cents?, credit_reset_day?}`, `provider_key.updated {key_id, provider,
  fields}` (plus `credit_cents`, `credit_reset_day` and their `previous_*`
  values when `fields` contains `credit`), `provider_key.credit_adjusted`,
  `provider_key.state {key_id, provider, state}`,
  `provider_key.reordered {provider, ids}`,
  `provider_key.deleted {key_id, provider, label, cleared_surface_pins,
  cleared_gateway_key_pins, cleared_preferred}`, `provider_key.preferred`,
  `provider_key.verified` and `provider_key.invalidated`
  `{key_id, provider, verification_state, reason}`. The request path's
  invalidation runs as principal `system:provider-key-verify`.
- WS: `provider_key.changed {id, provider, action}`, where `action` is one of
  `created|updated|state|credit|reordered|current|preferred|deleted|verified|invalidated`
  (`id` is null for `reordered` and a cleared preference). Use, error and spend telemetry publishes nothing; it is
  flushed every 30 s, and `GET /admin/provider-keys` folds the unflushed part in.

#### Monthly API credit

ChatGPT Pro / Business and Claude Max / Ultra / Team plans include a monthly
API credit; the provider API key of that organisation spends it. An admin
enters the credit on the key (`credit_cents`, `credit_reset_day`; OpenAI and
Anthropic keys only, the providers with a price table). The gateway then
estimates the spend itself (`api/src/services/provider-credit/`,
`api/src/services/gateway-upstream/meter.ts`):

- **Cycle.** A cycle starts at 00:00 UTC on `reset_day` (1–31; a day past a
  month's end is clamped to its last day) and ends at the next one
  (`next_reset_at`). A row whose stored cycle is not the current one reads as
  nothing spent, so nothing runs at the boundary.
- **Metering.** Every answer the forward commits for a key with a credit
  passes a tap that copies the bytes (decompressing gzip, deflate or br on the
  side) to a usage reader and the unchanged bytes to the client. Metered are
  POST requests to the paths `messages` (Anthropic) and `chat/completions`,
  `responses`, `completions`, `embeddings` (OpenAI) below the surface prefix;
  a 2xx answer there whose usage cannot
  be read counts in `unmetered_requests`, so the spend is then a lower bound.
  Usage comes from a JSON body (read up to 16 MiB) or from server-sent events
  (Anthropic `message_start` and `message_delta`, OpenAI's final chunk, which
  Chat Completions sends only with `stream_options.include_usage`; without it the
  spend is estimated from the length of request and answer, three characters per
  token, and the answer still counts in `unmetered_requests`; and
  Responses' `response.completed`). A client that disconnects is charged what
  was read until then.
- **Price.** Tokens (input, cache reads, short and long cache writes, output)
  times the dated table in `api/src/services/provider-credit/pricing.ts`
  (sources and retrieval date in the file), with Anthropic's long-prompt tier
  for Haiku 5.5, US-only inference ×1.1 and web search $10 per 1,000, and
  OpenAI's long-context tier above 272K input tokens. The speed factor is read
  from the answer (OpenAI `service_tier`, Anthropic `usage.speed`) and taken
  from the table per model: `priority`/`fast` and `ultrafast` cost the model's
  listed factor (Fast ×1.67 to ×2.5, Ultrafast ×3 or ×6, Anthropic fast mode
  ×2), Flex ×0.5; no tier, `default`, `standard`, `auto` and `scale` cost ×1. A
  faster tier without a listed factor for the model costs the provider's
  highest factor of that tier, an unknown tier value the highest of any tier,
  and an unknown `inference_geo` ×1.1. Dated model ids (`…-20250929`,
  `…-2024-08-06`) match their base id. A model the table lacks is priced at the
  provider's most expensive listed rate, per token kind and context tier, and
  shown in `unpriced_model`, never at 0. Batch discounts and requests outside
  this gateway are not seen; correct them with `POST
  /admin/provider-keys/{id}/credit`.
- **Storage.** Spend accumulates in memory and is flushed every 30 s with the
  key telemetry into `provider_api_keys.credit_*`.
- **Order.** See *Keys and failover* above: credit left by soonest reset,
  then keys without a credit, then used-up credits as a fallback.
- **Calibration.** The provider's refusal of a used-up credit is the only
  reading of the real balance. The first refusal of a cycle keeps this
  server's estimate at that moment (`credit_refused_spent_micros`, wire
  `refused_estimate_cents`) and is audited as `provider_key.credit_refused
  {key_id, provider, period_start, refused_at, credit_cents,
  estimated_spent_micros, fully_metered, metered_from, renewed_at}`. A cycle
  is *fully metered* when its start is a reset this server saw (a detected
  renewal set the reset day; a typed reset day clears `credit_renewed_at`, so
  a guessed boundary never counts) and this server metered the credit
  configuration from before the cycle started (`credit_metered_from` ≤ cycle
  start; a new credit, a new reset day and a manual correction move it to
  that moment).
  Only then is `estimate_error_percent` set: (estimate − credit) / credit in
  percent, negative when the estimate was too low. A cycle the credit was
  entered in, or one with traffic outside this gateway, does not measure it.
- **Renewal.** Plans renew their credit on their own date, not on the 1st.
  A key with a refusal this cycle is checked again: the
  `provider-credit-probe` owner worker sends its smallest billable request
  (Anthropic `POST {base}/messages`, `claude-haiku-5-5`, `max_tokens: 1`; OpenAI
  `POST {base}/responses`, `gpt-6-luna`, `max_output_tokens: 16`; a
  one-character prompt; a few millionths of a dollar, not metered) 10 minutes
  after the refusal and then every 30 minutes, through the forward's guarded
  agent; and a forwarded 2xx answer to a metered path on that key, from a
  request whose candidate list already carried the refusal, counts the same.
  Success records a renewal (`provider_key.credit_renewed {key_id, provider,
  source: probe|traffic, renewed_at, refused_at, previous_period_start,
  previous_reset_day, previous_spent_micros,
  estimated_spent_micros_at_refusal, reset_day, period_start}`): a new cycle
  starts on the UTC day it was seen, that day becomes `credit_reset_day`, the
  cycle counts as fully metered (the key was empty until then), and spend
  still buffered from before is dropped. Another refusal, a 404 for a retired
  probe model, a 429, a 5xx or a timeout leaves the refusal in place for the
  next probe. The provider's engine master switch suspends the probes. Limits: a credit that
  renews while it still has money left is not seen (it shows as spent until
  the configured reset day; the learned day then fixes the next months), and
  a success cannot tell a monthly renewal from bought credits.

Credits belong to a provider organisation, not to one key: two keys of the
same organisation share one balance, so give the credit to one of them. The
bar on the Provider keys tab is this server's estimate, not a provider reading.

The API keys page (`/admin/api-keys`) has three tabs selected by `?tab=`: **App keys** (the default, no parameter), **Who answers** (`routing`: one row per exposed API with who answers it, the standard model of each subscription engine, and the switch for all API traffic) and **Provider keys** (`provider-keys`: one group per provider). `#provider-<id>` opens the Provider keys tab at that provider, as do the retired `?tab=openai|anthropic|xai|moonshot` and `/admin/provider-keys`. The anchors `#configuration`, `#service-availability`, `#exposed-apis`, `#claude-proxy`, `#grok-proxy` and `#kimi-proxy` open the Who answers tab at their control. `?dialog=new&engine=openai|claude|grok|kimi` opens key creation with that API selected; key namespaces are independent of the selected backend.

One editor serves keys, new keys and APIs: "Follow the API" (keys only; all route fields null), an engine's subscription (`emulated` with that engine) and the provider's API key (`upstream`, optionally with `provider_key_id`, and with `fallback: "emulated"` or `"credit_drain"` plus its engine). Saving a key sends `PATCH …/keys/{id}` with the name if changed and, if the backend changed, its complete route. **Set all to…** sends the same PATCH once per listed key that changes; there is no bulk route. "Follow the API" is not offered while nobody answers the API (a console rule; the server accepts it). For an API the console writes the engine before the source on the way to a subscription and after it on the way to the provider, so no unchosen engine answers in between. A change to an API applies only to keys that follow it; an API's switch applies to all its keys. A key on a switched-off engine stays listed.

## Engine master switches

Messaging and portal engine-state checks read the owner's current state (`readFleetEngineState`), with no SQL. The admin startup gate redirects to setup only after a successful auth-status response confirms the installation is unclaimed; an unreachable API preserves the current route. Authenticated installations with an owner and at least one existing host skip automatic wizard offers even when no wizard completion record exists; a bare `/admin/setup` URL also returns existing fleets to the Overview; explicit `?step=…` setup links remain available.


One fleet-wide on/off per engine (`api/src/services/engine-switch.ts`). Off
means **suspended**, never removed: host engine assignments, accounts, canonical
auth, keys and installed CLIs are all kept, and switching it back on restores
everything without a reinstall.

**Visibility rule.** A switched-off engine is not part of the fleet for any
operational surface: it appears nowhere except the Engines page (its master
switch, and while the engine is off the last row, which removes it from the
fleet) and the progress of that removal. This applies equally to Codex, Claude,
Grok and Kimi:

- Admin console: every per-engine list reads one store,
  `frontend/src/lib/engines/fleet-engines.ts`, fed by
  `GET /admin/engines/active` (`admin.read`, so every signed-in viewer gets it).
  Overview, Usage limits (the rows of "Warnings and resuming"), Accounts
  (engine filter, groups, Add account), Hosts (Add host, Quick VM, engine logos
  and filter, a host's engine switches and version exceptions), the engine step
  of setup, command output filtering, speech input, retention of agent sessions,
  Chatty's automatic priority, the engine pickers of memories and feedback,
  agent-rule previews, the engine filter of Agents, and the pickers on API keys
  show only enabled engines. A stored
  switched-off value (memory provenance, feedback review engine, current API
  backend) stays visible as the current value only.
  Accounts of a switched-off engine are kept but hidden (a muted count says so);
  a host keeps a switched-off assignment, which the host Engines toggles
  preserve when another engine is changed. A guard test
  (`frontend/src/lib/engines/engine-list-guard.test.ts`) fails when a component
  iterates the fixed engine list outside the allowlist.
- Unknown state (loading, error, malformed) keeps the all-enabled fallback, so
  a transient failure never hides Codex; the server still refuses a
  switched-off engine on its own.
- Clients: `/companion/v1/quotas` omits switched-off engines (Android
  companion, plasmoid); host daemon cards and Agent Messaging already list only
  active host engines; served guidance builds its Model Class Check table from
  active host engines; the cxx launchpad and `cxx update` skip suspended engines.
- Historical consumption and audit rows keep their engine values; they are
  history, not availability. These display filters neither delete stored data
  nor prove completion of a Destroy/purge operation.
- Explicitly invoking a suspended engine's wrapper (`cgx`, `cgx doctor`, …)
  still explains that it is suspended fleet-wide.

- Storage: `versions` rows `codex_engine_disabled`, `claude_engine_disabled`,
  `grok_engine_disabled`, `kimi_engine_disabled` (truthy = off). A missing row
  means on. Reads come from the owner's current state.
- `GET /admin/engines/active` (`admin.read`) →
  `{engines:[{engine,label,enabled}]}`, four rows in canonical order, no actor,
  timestamp or host counts. The console's only engine-visibility source.
- `GET /admin/engines/state` (`settings.read`) →
  `{engines:[{engine,label,enabled,updated_at,updated_by,assigned_hosts}]}`,
  always four rows in canonical order; `assigned_hosts` counts active hosts
  carrying the engine.
- `POST /admin/engines/{engine}/state` (`settings.manage`) with `{enabled: boolean}`
  returns the updated row plus `previous` and `hosts_suspended`. One transaction
  writes the flag, bumps every host's `config_version` (so each signed wrapper
  config is re-baked), suspends Agent Messaging for that engine on every host
  carrying it (the host-level engine-removal path), and writes the audit row
  `admin.engine.state` `{engine, enabled, previous, actor, hosts_suspended}`.
  Then it publishes `engine.state.changed {engine, enabled}` and
  `settings.changed`. Repeating the current state is a no-op. All four may be
  off at once; the admin API never depends on an engine.
- Host routes refuse a switched-off engine with `403 engine_disabled` and
  `scope:"fleet", engine` (`POST /auth`, `/auth/sessions`, `/sync/status`,
  `/sync/bootstrap`, `/claude/usage/report`, `/claude/banked-resets/report`, `/cron/check`, `/cron/report`,
  `/host/lane`, `/mcp`, `/skills`, agent-portal and Agent Messaging
  registration and bridges).
  Host-level removal keeps the same code with `scope:"host"`, and wins when both
  apply. `/auth/sessions/heartbeat` and `/auth/sessions/release` check only the
  host assignment, so a running session keeps the lease it holds; the server
  stops refreshing on its behalf (a Grok heartbeat returns
  `refresh_state:"suspended"` without calling the refresher).
- `GET /wrapper/v2/config` (and every `/wrapper/v2/*` download) checks only the
  host assignment. A suspended engine still gets a **200** signed config whose
  `host.fleet_disabled_engines` lists the switched-off engines and whose
  `agent_messaging` / `remote` blocks are off. It is deliberately not a 403:
  wrappers delete an engine's alias and config on 403 `engine_disabled`, and a
  host whose every engine was suspended could then never recover.
  `host.engines` / `host.engines_list` stay the assignment in both the signed
  config and `/auth` (`host.fleet_disabled_engines` is separate), so drift
  detection never mistakes a suspension for a removal. `/versions` and the
  `/auth` `versions` block carry `fleet_disabled_engines` too.
- Gateways: a request whose **effective backend** (key assignment, else endpoint default) is switched off returns `503 api_disabled`
  (`reason:"backend_engine_disabled"`, `engine`) in the surface's own wire
  envelope. Keys using another enabled engine keep serving, including when the endpoint default is disabled. The endpoint kill switch still blocks every key on that endpoint.
- Admin actions that would reach a provider, the runner or a host for a
  switched-off engine return `409 engine_disabled` (`scope:"fleet"`): canonical
  auth stores (admin upload, seed, bootstrap — the `storeCandidate` chokepoint),
  `/admin/auth/seed-command`, `/admin/runner/run{,-claude,-grok,-kimi}`,
  AI-assist drafts (Codex), minting an installer
  for it, and newly assigning it to a host (`/admin/hosts/register`,
  `quick-register`, engines edit, installer "add engine").
  An engine a host already carries may stay assigned. Omitted engines on
  register fall back to `DEFAULT_HOST_ENGINES` minus switched-off ones.
  `/install/{token}` and `GET /seed/auth/{token}` answer with an
  `engine_disabled` installer error without consuming the token.
- Background work skips the engine: the auth-verification worker neither
  verifies nor refreshes it, the Grok refresher refuses, and the
  ChatGPT usage worker polls nothing while Codex is off.
- Config editing (model defaults, AGENTS/config documents, authoring, host
  previews) stays available while an engine is off.
- `/admin/overview` carries `fleet_disabled_engines`; setup status drops
  switched-off engines from `default_engines` and from its `auth_<engine>`
  next actions.


### Engine destroy

Suspending an engine keeps everything; *destroy* removes it from every host.

- **Targeted hosts** (`destroyTargetsHost` in `api/src/services/host-engine-policy.ts`): a host that carries the engine, or that ever reported the engine's native CLI version or credential digest (`<engine>_client_version`, `<engine>_auth_digest`). Host-level unassignment removes only config and alias and never clears those columns, so a host that dropped the engine earlier still holds its home and credentials and is targeted as well.
- `POST /admin/engines/{engine}/destroy` (`settings.manage`) `{confirm: "<engine>"}` requires the engine to be suspended. One transaction writes the `versions` row `<engine>_engine_destroy` (`{request_id, requested_at, requested_by}`), inserts one `engine_destroy_hosts` row (`pending`) per targeted host, bumps every host's `config_version` and audits `admin.engine.destroy`. Idempotent: an open request is returned with `already_open`, and hosts targeted since are added. An engine that is not suspended is refused with `409 engine_not_suspended`. `GET` returns `{engine, request, counts, hosts:[{host_id,fqdn,status,residue,reported_at}]}`; `POST .../destroy/purge` takes `{force?}` and drops the engine's stored credentials, accounts and host assignments, refused with `409 engine_destroy_incomplete` while hosts are unfinished unless `force` is set.
- The signed wrapper config carries `host.destroy_engines: [{engine, request_id}]` for hosts that have a progress row **or are targeted without one** (a host that came back later with an old install). Progress lists such a host as `pending`, purge counts it as unfinished, and its first `POST /host/engine-destroy/report` creates its row; a report from a host the request does not target is ignored (`recorded:false`). Wrappers that predate the field self-update on their next cron tick (fleet `auto_update_enabled`) and then apply it.
- The internal advisor host is re-created at boot with every engine except those with an open destroy request, so purge stays effective across restarts.
- The cxx cron coordinator (`internal/cron/destroy.go`) runs `internal/enginedestroy` once per request id: native shim, alias, signed config, `~/.cxx/engines/<engine>`, npm-global install, the engine's home (`~/.grok` + `~/.cgx`; `~/.claude` + `~/.clx` + managed `mcpServers` in `~/.claude.json`; `$CODEX_HOME`/`~/.codex`), recognized idle temp runtime dirs and shell alias lines (the `alias <native>='<wrapper>'` line and its `# Added by <wrapper>` comment in `~/.bashrc` and `~/.zshrc`, for every engine since routine 3; routines 1–2 stripped only Grok's and Kimi's).
  - Destruction refuses the user home and every ancestor (also through intermediate symlinks); custom native homes in dedicated directories remain supported.
  - Shared-temp Grok cleanup requires a private directory owned by the current UID, its regular lifetime marker, an exclusive lease and an idle process fence.
  - Unrecognized or foreign directories are preserved, and active owned directories are reported as residue for retry. User-authored `mcpServers` and other engines are untouched.
  - It also removes symlinks in `~/.local/bin` and `~/bin` that point into one of those trees and no longer resolve (a native installer's `~/.local/bin/grok`); links that resolve or point elsewhere stay.
  - It reports `running`, then `done` or `failed` with the residue to `POST /host/engine-destroy/report`, and writes `~/.cxx/state/engine-destroy-<engine>.json` (`{request_id, routine}`) only after a fully clean run, so failures retry on the next tick.
  - A marker from an older routine (`routine` below `enginedestroy.Routine`, unversioned markers count as 1) does not count as done: the host runs the idempotent routine once more and reports again, so cleanup added later reaches hosts that already finished. The destroyed engine's config is never re-persisted afterwards.
- `GET …/destroy` returns progress; `DELETE …/destroy` cancels (hosts that already finished stay destroyed); `POST …/destroy/purge {force?}` deletes the engine's auth payloads/entries, canonical head, provider accounts and sessions, seed/install tokens, host auth state and unassigns the engine from hosts that have another engine.
- `POST /admin/engines/{engine}/state {enabled:true}` is refused (`409 engine_destroy_open`) while a request is open.
- Destroy is irreversible for native credentials and history on the hosts.

## Host-facing

- `X-Request-Id` accepts `[A-Za-z0-9._-]{1,128}`; absent or malformed values
  receive a generated ID before request logging starts. Incoming/completed
  log entries, `req.id`, and the response header share the same ID.
- Base URL for baked wrappers/installers honors `PUBLIC_BASE_URL` when set; otherwise it is derived from trusted `X-Forwarded-Host`/`Host` + trusted `X-Forwarded-Proto` (`TRUST_X_FORWARDED=1` and the socket peer address in `TRUSTED_PROXY_CIDRS`). If no valid base can be resolved, installer creation fails and host `/auth` responses omit per-host wrapper baking metadata.
- Base URL policy: with `PUBLIC_BASE_URL_REQUIRED=1` (default) installer-command creation fails with `server_misconfigured` while neither `PUBLIC_BASE_URL` nor `CODEX_SYNC_BASE_URL` is set. There is no request-time host/port validation against `PUBLIC_BASE_URL`.
- MCP origin policy: `/mcp` has no origin allowlist — while `MCP_ALLOW_REQUEST_HOST_ORIGIN` is off (the default) any request that sends an `Origin` header is rejected with 403, and enabling it accepts every origin.
- Contract schemas for critical host responses live under `docs/contracts/` and are CI-gated: `auth-retrieve.schema.json`, `auth-store.schema.json`, `versions.schema.json`, `sync-status.schema.json`, and `sync-bootstrap.schema.json`.
- Pruning: hosts inactive for `inactivity_window_days` (default 30; set to `0` to disable; configurable in `/admin/settings`) are deleted at each host's own deadline by the owner's portal worker and when the admin host list is read, never on host requests or registration. Never-provisioned hosts older than 30 minutes are also pruned. Hosts with `expires_at` in the past are pruned as well (temporary/rescue hosts; expiry is refreshed on successful host contact; `POST /admin/hosts/{id}/temporary` clears it). A connected host is pruned only for its expiry. `GET /admin/hosts/{id}/detail` reports the next of these deadlines as `removal_at`. Each prune is logged as `host.pruned`.
- `POST /auth` — retrieve/store canonical `auth.json` for the calling host. Requires API key (`X-API-Key` or `Authorization: Bearer`).
  - Engine resolution is multi-source: request body `engine`, query `?engine=...`, `X-Engine`, then wrapper user-agent fallback (`clx` => `claude`, `cgx` => `grok`, `ckx` => `kimi`), defaulting to `codex`; if that engine is not enabled in the host's `engines` set the server returns `403 engine_disabled`.
  - `command` defaults to `retrieve`; `last_refresh` and `digest` are optional on `retrieve` (fresh-install/missing probes omit them), and when supplied they must be RFC3339 within the accepted bounds (≥ 2000-01-01, ≤ now+300s) and 64-hex respectively.
  - `store` needs an `auth` payload with RFC3339 `last_refresh` plus `auths`; when `auths` is missing, Codex synthesizes it from `tokens.access_token` / `OPENAI_API_KEY`, while Claude synthesizes `auths["api.anthropic.com"]` from `api_key`, `anthropic_api_key`, `ANTHROPIC_API_KEY`, or `claudeAiOauth.accessToken`.
  - The payload may include `session_started_at` (RFC3339) for compatibility with long-running clients.
  - Tokens are canonicalized and quality-checked (no whitespace, min length `TOKEN_MIN_LENGTH` default 24 with an 8-char floor, rejects placeholders/low-entropy).
  - Store requests are serialized per engine, runner-validated, and compare-and-swapped against canonical again before persistence; only recognized provider authentication rejection is definitive, while runner/provider/CLI infrastructure failures reject the upload without poisoning canonical auth.
  - Retrieve/startup responses do not run live runner probes; they report the latest stored verification verdict maintained by the background auth-verification worker.
  - Claude runner validation uses native Claude CLI validation for `claudeAiOauth` / `sk-ant-oat...` account-login payloads, and uses the direct Anthropic messages API only for genuine API-key credentials; Anthropic `rate_limit_error` probes count as valid credentials with temporary quota pressure; so does a Claude or Codex CLI probe that exits with a subscription usage limit ("You've hit your weekly limit", "You’ve hit your usage limit"), and a Claude verdict the runner left inconclusive is upgraded by a quota-free Anthropic OAuth profile lookup that answers 200 (`auth_limited:true`, `verified_by:"oauth_profile"`). Full accounts are the normal case and must verify.
  - A 503 `runner_unreachable` carries `runner_reachable` and, when given, the runner's `runner_reason`.
  - The same runner-validation/update path also applies to admin `/admin/auth/upload` and `/seed/auth/{uuid}` uploads, so runner `updated_auth` can become canonical from any upload path.
  - Canonical payloads may be system-owned (`source_host_id = null`) and still count as valid canonical auth.
  - Canonical auth, recent digests, and last-served host state are all engine-scoped; no two engines share one canonical payload pointer.
  - When the client digest differs but `last_refresh` matches canonical, `retrieve` returns `upload_required` and a runner‑validated `store` may update canonical.
  - Optional `installation_id` must match the server’s `INSTALLATION_ID` when provided; mismatches return `403 installation_mismatch` while omitted values are treated as legacy clients.
  - Responses include status (`valid`/`upload_required`/`outdated`/`missing` for `retrieve`; `updated`/`valid`/`outdated` for `store`), optional `action:"store"` on retrieve when an upload is required, `versions` (client/wrapper plus `client_version_fetched_at`, `client_version_enforce_exact`, `wrapper_sha256`, `wrapper_url`, `auto_update_enabled`, runner telemetry, and `installation_id`), `api_calls`, `quota_hard_fail`, `quota_limit_percent`, `quota_week_partition` (0/off, 5, or 7), `cdx_silent`, and optional `host` metadata (fqdn/status/last_refresh/claude_last_refresh/updated_at/expires_at, client_version/client_version_override/claude_client_version/claude_client_version_override/agents_document_id_override/wrapper_version/claude_wrapper_version, secure/vip/allow_roaming_ips, `engines` plus parsed `engines_list`, insecure window timestamps + `insecure_window_minutes`, `browseros_mcp_enabled`, optional `lane_preference` (`normal` or `null`; a stored legacy `spark` is served as `null` because the Spark lane is retired) for wrapper lane steering, optional `model_override` / `reasoning_effort_override` for Codex, `claude_model_override` / `claude_reasoning_effort_override` for Claude, and the `grok_*` host fields listed in [interface-cgx.md](interface-cgx.md) for Grok).
  - The Codex fleet target has an internal minimum floor of `0.125.0`; lower fleet pins, lower host overrides, and stale GitHub/cache results are all raised to that floor.
  - Every engine resolves the served target the same way: the fleet pin from the `versions` table (an aliased `latest`/`auto` pin resolves to the cached upstream release), then any fleet-wide exact lock, then the calling host's own `client_version_override` / `claude_client_version_override` / `grok_client_version_override` / `kimi_client_version_override` column, which wins over both and forces `client_version_enforce_exact=true`.
  - `client_version_enforce_exact=true` means wrappers must match the target exactly (upgrade or downgrade).
  - `client_version_enforce_exact=false` means the target is floor-only and wrappers only upgrade toward it.
  - `auto_update_enabled=true` enables background binary updates: one shared 15-minute maintenance schedule plus detached launch-triggered catch-up. Foreground sync does not run installers or reconcile schedules.
  - Disabling auto-update stops binary updates and also removes the nightly maintenance line (the signed `wrapper.auto_update` carries the same effective value); launches keep running their own content/auth maintenance and later policy rechecks. An unset fleet flag counts as enabled.
  - Distributable canonical auth is returned only when the server copy is older-client-authoritative; a selected `verification_state=failed` lineage is reported as `outdated` without an `auth` blob. Codex responses always include a `chatgpt` object.
  - With a readable snapshot it carries status/plan and provider flags (`rate_allowed`, `rate_limit_reached`, `spark_rate_allowed`, `spark_rate_limit_reached`) and exposes both quota lanes: `normal_window` and optional `spark_window` (each has `primary_window` + `secondary_window` with `used_percent`, `limit_seconds`, and reset timings), plus lane metadata (`spark_limit_name`, `spark_metered_feature`).
  - With no snapshot, or when its read fails, the object is `{status:"unavailable", active_quota_lane:<host-effective lane>}` rather than `null`/omitted.
  - Its `active_quota_lane` is always `normal`: the Spark lane is retired, and stored Spark preferences do not activate it.
  - Optional Spark fields remain readable for historical snapshot compatibility.
  - Legacy clients keep working via the compatibility keys `primary_window` and `secondary_window` (mapped to the normal lane).
  - `next_eligible_at` and daily partition metadata remain unchanged; the server refreshes snapshots opportunistically with a 5-minute cooldown.
  - When reverse DNS enforcement is enabled (globally or per-host), `/auth` requests are rejected unless the caller IP appears in the host's A/AAAA records **and** the PTR record resolves back to the host FQDN.
  - Denials expose stable reason details used by wrappers and tooling: `reverse_dns_mismatch`, `insecure_api_disabled`, and `installation_mismatch`.
  - Insecure hosts default to API deny for retrieve-style access: registering an insecure host opens a provisioning window (defaults to 30 minutes, or `duration_minutes` from `/admin/hosts/register` when provided); **Open access** on the host's page opens a sliding `/auth` window of up to 480 minutes, and each non-store `/auth` call extends the window by the configured duration.
  - Submitted `/auth` `store` payloads are always treated as candidates regardless of insecure window/approval state, but still require normal auth/IP/reverse-DNS/installation checks and runner validation before persistence. "Disable" closes the window immediately.
  - When insecure approvals are enabled and an admin websocket client is connected, closed-window `retrieve` requests return HTTP 423 `Insecure host approval pending` and `cdx` polls until approved or denied; pending approval requests auto-deny after five minutes and then return `403 insecure_denied` to the polling host; a request the host stops polling for 30 seconds is retired as `expired` (no cooldown) and replaced by a fresh one on the next poll.
  - Active insecure-domain allows auto-open windows for matching subdomains during their allowed window, and those domain allow entries auto-revoke once the window expires. A permanent rule (`enabled_until: null`) has no end: use never writes one into it, only revoking it or closing all access ends it.
  - When `host.secure` is `false`, the last exiting auth-aware cdx/clx process purges native credentials while preserving explicit logout intent.
  - `retrieve` accepts the client digest as `digest`, `auth_digest` or `auth_sha`.
  - A request refused because the insecure window is closed returns `403 Insecure host API access disabled` (or `423 Insecure host approval pending` when approvals are enabled).
  - Responses also carry the boolean `runner_applied` plus, when runner validation executed, `validation`.
- Claude `/auth` retrieve/store responses include `claude_usage` from the
  latest stored Claude usage report; `/sync/bootstrap` and `/sync/status`
  include the same field inside their optional `auth` response. An available
  snapshot has `status:"ok"`, its original `fetched_at`, source/host metadata,
  and `five_hour_window` / `seven_day_window`, each containing nullable
  `used_percent` and `resets_at`; flat percentage/reset compatibility fields
  are also retained. No report returns `{status:"unavailable"}`. Availability
  is distinct from freshness: reading auth does not refresh the timestamp or
  contact Anthropic. A real `0` is preserved and a missing value remains null.
  Codex responses continue to carry `chatgpt` and never carry `claude_usage`.
- Grok `/auth` retrieve and store, and the optional `auth` object on
  `/sync/bootstrap` and `/sync/status`, include `grok_usage` only when
  `engine` is `grok`. It is the stored billing-period reading the Overview
  already shows. `status` is `ok` or `unavailable`. An `ok` reading also has
  `used_percent` (a number, not an integer), `period` (`weekly`, `monthly`,
  or null), `resets_at`, `fetched_at`, and `stale`. `starts_at` is included
  when the provider reported the period start. Codex and Claude
  responses never carry `grok_usage`. The field itself is display-only: it
  does not enable quota hard-fail or another provider call. The server
  scores the same reading for account selection and live switching
  (see the account policy below). A
  missing account or an unreadable snapshot is `{status:"unavailable"}`.
- `/auth` native credential normalization: Codex selection matches native
  `AuthDotJson`: explicit `auth_mode` wins; otherwise a present top-level
  `OPENAI_API_KEY` wins over `tokens.access_token`. Accepted input is persisted
  as one native `chatgpt` or `apikey` shape with the shadow credential removed;
  unsupported modes fail closed, while legacy nested/auths keys are normalized
  before live verification. Claude selects native `claudeAiOauth` before API-key
  aliases and rejects `sk-ant-oat...` outside a non-empty native OAuth object.
  Codex and Claude strip the unselected native shadow and every non-native `auths`
  target before live verification and persistence. Pending, failed,
  non-canonical legacy, partial/stale-fingerprint, and fingerprint-mismatched
  rows never include auth bytes in retrieve/bootstrap. The worker immediately
  probes and reissues a nominally verified unsafe row, even when only its
  fingerprint metadata—not its canonical body—needs replacement. When a store
  probe changes the native credential before returning non-OK, persistence
  quarantines that replacement and atomically marks the same-lineage head
  failed only if that exact row is still selected. Unrelated credentials and a
  different concurrent compare-and-swap winner remain distributable.
- Gateway traffic verification credits the exact canonical snapshot executed
  by that request. Concurrent completions cannot verify a replacement, revive
  a failed/superseded generation, or rate-limit evidence for a newer head.
  Runner native files contain no spendable refresh material; Claude debug
  captures use the same stripped projection. See [session credential
  resilience](auth-resilience.md) for wrapper propagation and agent notices.
- `/auth` engine/timestamp compatibility: invalid explicit body/query/header
  engine hints return validation errors instead of falling back to Codex.
  RFC3339 values are calendar-validated, retain up to nine fractional digits,
  and are ordered without JavaScript millisecond collapse. Legacy Claude
  payloads may synthesize `auths` from `tokens.anthropic_api_key` or
  `tokens.ANTHROPIC_API_KEY` in addition to the top-level/native forms above.
- `/auth` canonical-ordering clarification — stores are serialized per engine
  inside the API process and compare-and-swapped again after the runner call.
  `last_refresh` values are normalized and compared as RFC3339 instants at
  nanosecond precision, not as text or JavaScript milliseconds. An upload from
  any host, admin, seed, or bootstrap path advances canonical only after a
  configured live runner returns a positive verdict; runner absence,
  transport/timeouts, provider 5xx responses, quota/model errors, and
  unrecognized CLI failures reject the upload without moving the canonical
  head. A changed runner readback must remain structurally runnable for the
  selected engine, retain the submitted credential kind, and retain any
  existing OAuth refresh token. Non-definitive or failed replacements may be
  retained as quarantined `pending`/`failed` history for diagnosis or retry,
  but are never selected by `auth_canonical_heads`, recorded as served, or
  included as `auth` in a host response. A previously verified explicit head
  that later fails verification is withheld; resolution does not fall back to
  an older credential behind it. An older candidate may repair that head only
  after live runner verification and receives the minimum generation strictly
  after the row it repaired. An accepted digest change on an exact timestamp
  tie is likewise restamped at least 1 ms after the selected lineage; runner
  `updated_auth` follows the same rule when its native file omitted or retained
  `last_refresh`. The advanced stamp must remain within the normal `now+300s`
  bound or the store fails closed. Equal/same-digest stores are idempotent.
- `/auth` credential-generation arbitration — canonical selection uses the
  engine's explicit `auth_canonical_heads` pointer, not a client timestamp.
  OAuth access/refresh pairs are compared through keyed HMAC fingerprints;
  plaintext tokens are never logged or stored in the ledger metadata. An exact
  match to a superseded generation returns `status:outdated` with
  `candidate_result:historical_replay` and never reaches the runner. Host OAuth
  candidates with comparable native `iat`/expiry metadata must be strictly
  newer than the current canonical generation; runner descendants, admin
  uploads, seed uploads, and opaque API-key candidates retain their existing
  validation/source policy. Responses expose `canonical_generation`; store
  responses may additionally expose `candidate_result` and
  `candidate_rejected_definitive` for guarded wrapper convergence.
- `DELETE /auth` — uninstall auth registration. `?engine=codex|claude|grok|kimi` removes
  only that engine, its host digest/state, and engine-specific version metadata
  when another engine remains and returns `{deleted_engine,remaining_engines}`;
  uninstalling the last engine removes the host. Wrappers delete shared
  `cxx`/aliases/cron only from an authoritative last-engine response; partial
  responses retain the remaining alias and shared artifacts, while offline,
  non-2xx, or malformed responses preserve all shared artifacts.
  Legacy requests without `engine` retain whole-host deregistration. IP binding
  is enforced unless `?force=1`; both paths are transactional and audit logged.
- `POST /sync/status` — batched startup diff probe for AGENTS.md and baked `config.toml`. Requires host API key + IP binding. Body accepts local digests (`agents.sha256`, `config.sha256`) plus optional host-user context. The `agents` block includes canonical `base_sha256`, combined `managed_sha256`, separate policy/features digests, and stable `sections` diagnostics for the mandatory fleet/safety/hard-stop prefix (`fleet_identity`, `safety_floor`, `hard_stops`, plus `standing_authorizations` and `response_style` when the posture or verbosity level renders them) and the feature blocks `skills`, `memories`/`memory_routing`, `projects`, `browseros`, `secrets`, `api_keys_in_chat`, `agent_messaging`, `git_director`, and `file_transfer`. Metadata describes guidance, never inventories. Optional `include_auth` retains the existing auth semantics. Contract: `docs/contracts/sync-status.schema.json`. The response carries `status` (`ok` | `update`), `reasons[]`, `versions`, `host_users` and, unless the request sends `include_auth:false`, the `/auth` retrieve result under `auth`; `POST /sync/bootstrap` follows the same rule. The `sections` diagnostics also name the `git_commit_messages` block.
- `POST /sync/bootstrap` — batched startup payload endpoint. Uses the same input shape as `/sync/status`; when updates exist it returns changed payloads in one response (`agents.content`, `config.content`) plus `host_users`.
  - Every successful response includes the compatibility key `sessions:{now,today,month}` for the shared cdx/clx/cgx/ckx `ACTIVITY` section. Its counters are always zero; current connection activity is available through connection-owned presence. Wrappers pair them with their local same-UID wrapper process count and label the rows `local procs`, `hosts 30m`, `syncs UTC day`, and `syncs UTC month`.
  - The `agents` block carries the same `base_sha256` / `managed_sha256` / `sections` metadata as `/sync/status`, so hosts and operators can inspect which feature hints affect the served engine/host document before or after a content fetch.
  - A Codex wrapper that sends `codex_skill_entries: true` receives the complete `codex_skills` set of native menu entries. The entries contain a short `SKILL.md` and an `agents/openai.yaml` invocation policy, while the full manifest and support files are read through MCP `resource_read` at `skill://{slug}` and `skill://{slug}/{path}`. With managed MCP disabled the set is empty, which retires owned entries. Omitting the field preserves local entries, including during `include_content:false` warm launches. The existing `skills` digest map also suppresses unchanged Codex entry bodies.
  - With usable orchestrator MCP (`agents.memory_routing.enabled=true`), Claude uses the same MCP Skill content path and receives an explicit empty `claude_skills` list to prune only previously fleet-owned native Skill directories. Omission is not a deletion instruction. This uses the managed configuration gate, not a live connectivity probe; transient MCP outages do not switch transport. Without usable MCP, Claude receives `claude_skills`, the complete live set of native fallback directory bundles; each changed source-owned item includes its rendered `SKILL.md` plus every `skill_files` entry, and the bundle digest changes when either the manifest or a support file changes. Reading Skill content through MCP does not register native Claude Skills or activate their native slash-command, hook, or filesystem semantics.
  - A wrapper that sends `agents_child` (its local digest of the file, or an empty string) also receives `agents_child`: the short document for native subagents (card #8, `api/src/services/guidance/child.ts`). It holds the policy title and scope clause, the Safety Floor, Hard Stop Lines and Standing Authorizations for the host's posture, the Child lane of the work lanes with the lane closing sentence, and the host-specific instructions. The fleet part is about 3.4 KB against about 33 KB for the main document on a production host; host-specific instructions add the same bytes to both. Same digest protocol as `agents` (`unchanged` omits `content`; `sha256`, `size_bytes`). `missing` means the host is served no main document; `not_applicable` means the main document renders no work lanes (Agent Messaging and the Git Director both off), and children keep the main file. Wrappers that omit the field never see it. No wrapper writes it yet; see `docs/engine-parity.md` → *Native-child document*.
  - Grok hosts receive `grok_skills` in the same shape and install it under `~/.grok/skills/<slug>/`. Both native bundles honor an optional request `skills` map of `{slug: sha256}` digests: content and files are omitted for a slug whose reported digest matches.
  - Optional `include_auth` (default true) adds the same auth block as `/sync/status`; optional `auth_candidate` lets the endpoint auto-run the runner-validated `/auth` store path before returning canonical auth. Native Claude candidates without `last_refresh` are canonicalized for comparison first: if they match canonical they return `valid`; if they differ and are usable they are stored with a server timestamp instead of being overwritten by canonical auth. Successful inline stores add the `auth_stored` reason. When `include_auth=false`, no `/auth` retrieve/store path runs.
  - Optional `include_content:false` (communicator warm-cache launch) skips every content renderer: no MCP bearer is minted. The response omits `agents`, `config`, `memory_routing`, `claude_*`, `grok_skills` and `sessions`, and carries `content: "omitted"`. Contract: `docs/contracts/sync-bootstrap.schema.json`.
- The `sessions` counters are zero placeholders for all four engines.
- Bootstrap version snapshots and wrapper/platform projections are reused only
  within that request. Credential-store attempts and Grok refreshes invalidate
  them; failed reads are discarded so fallback reads retain their retry behavior.
  Each later request refreshes independently.
- Bootstrap candidate arbitration is fail-safe: deterministic malformed,
  unusable, or provider-rejected candidates set
  `auth.candidate_credential_rejected:true`, which tells the wrapper that the
  exact submitted generation cannot launch even when no canonical replacement
  exists. When an older verified canonical is also available,
  `auth.candidate_rejected_definitive:true` is emitted only with
  `status:outdated`, `verification_state:verified`, and an `auth` object; that
  stronger tuple is the only authority for replacing a locally newer candidate.
  When the selected head is failed and a usable candidate falls back after an
  infrastructure error, `auth.candidate_matches_failed_canonical` reports the
  server-side credential-identity comparison. `false` proves the local
  candidate is distinct and may be used while upload retries; `true` or an
  omitted/uninspectable comparison never bypasses the failed-head gate.
  Transient runner/provider/CLI/HTTP failures omit it and preserve the newer
  client generation for retry. Pending/failed history is quarantined and never
  returned; a failed explicit head is withheld rather than bypassed by an older
  historical row.
- `rejected_canonical` (Claude only; optional on `POST /auth`
  retrieve and `POST /sync/bootstrap` without `auth_candidate`) reports that
  Claude Code on the host could not refresh the canonical login the wrapper
  installed: `{digest, reason:"refresh_rejected", last_refresh?, account_uuid?}`.
  `digest` is the lowercase SHA-256 of the canonical the wrapper installed; no
  credential material is sent. The field is validated strictly (422
  `validation_failed` for a non-object, a bad digest, another `reason`, a
  non-RFC3339 `last_refresh`, an empty or overlong `account_uuid`, or any engine
  other than Claude); unknown keys inside it are ignored. The server acts only
  when the digest is exactly the current head of a provider account, that head
  is `verified`, it is a Claude OAuth login with a refresh token whose access
  token has expired (Claude Code would not have refreshed a live one), and a
  reported `account_uuid` matches the stored one. Then it marks that head
  `failed` with the reason "Claude Code on <fqdn> could not refresh this login
  (rejected by the provider) at <iso>" (under the account's store lock), writes
  the audit action `provider_account.login_rejected` (`account_id`,
  `payload_id`, `host_id`, `reason`, `canonical_last_refresh`,
  `reported_last_refresh`), publishes `auth.invalidated {engine, account_id}`
  and `accounts.updated {account_id}`, and re-runs the account policy so live
  scopes are moved off the account. The server never refreshes or spends the
  refresh token. The answer is the ordinary retrieve result for the now-failed
  head plus `rejected_canonical_result`: `applied`, `already_failed` (a retry),
  `stale` (the digest is not an account head, e.g. another host's newer upload
  already replaced it; logged at debug) or `declined` (the head did not
  qualify). The wrapper stops reporting the generation after any of the first
  three. The engine-wide `auth_canonical_heads` row is not changed. Leases skip
  the failed head (`ProviderAccountsService.acquire` and the owner picker need a
  verified head); `GET /admin/accounts` shows the row with
  `refresh_state:"login_required"` and `refresh_error:"refresh_rejected"`. A new
  valid login of the account (`clx accounts add`, Replace credentials, or any
  live-verifiable upload) becomes the verified head again. Account rows carry
  `access_expires_at` for every engine and state and `login_health`
  (`GET /admin/accounts`), so the console shows a verified login whose access
  token expired as "Sign-in not checked" (or "Sign-in in use" while sessions on a
  host run on it, see Companion API 2 › Accounts › `in_use`), and a rejected
  one as "Sign-in needed" with `login_rejected_host` / `login_rejected_at`. Codex has no such report:
  see `docs/interface-cdx.md`.
- `upload_required` is deliberately not a successful sync acknowledgement. The
  server records the presented digest/timestamp in the host's engine-specific
  drift fields for operators, but does not write `host_auth_states` or claim
  that canonical auth was served until the candidate passes the store gate.
- The embedded `/auth` and bootstrap-auth `versions` block is the engine-scoped
  `VersionSnapshot`: client target/override/exactness, wrapper version/hash/URL,
  engine-specific runner state, API and effective host auto-update flags, `cdx_silent`/`clx_silent`,
  installation ID, and engine. Quota controls and ChatGPT telemetry are sibling
  auth fields, not nested version fields.
- `POST /host/users` — record the calling host’s current `username`/`hostname` and return all known users for that host. Requires host API key (`X-API-Key` or `Authorization: Bearer`) and IP binding. Response: `{ users: [{ username, hostname, first_seen, last_seen }, ...] }`. Rows are deleted automatically when the host is removed.
- `GET /host/lane` — returns Codex-only lane steering metadata for the calling host. Explicit Claude hints return `422`; a host without Codex enabled returns `403 engine_disabled`. Requires host API key + IP binding and applies insecure-window checks. Response includes `lane_preference` (`normal`/`null`) and `effective_lane:"normal"`; a stored legacy `spark` preference reads as `null`.
- `POST /host/lane` — Codex-only; rejects Claude hints and Codex-disabled hosts before changing lane or insecure-window state. Set/clear host lane preference with body `{ lane: "normal" | null }` (use `null` to clear; the retired `"spark"` sent by old wrappers is accepted and stored as `null`). Requires host API key + IP binding and applies insecure-window checks. Changes affect wrapper lane steering on the next `cdx` run.
- OpenAI-compatible API:
  - Native execution failures return `502 runner_failed`; the runner retains the last 500 characters of its diagnostic so a CLI banner cannot hide the provider error. The runner image pins its Codex CLI (a build argument in `runner/Dockerfile`); successful key validation and model listing alone do not verify generation.
  - Gateway execution uses `AUTH_RUNNER_EXEC_TIMEOUT` (default 600 seconds), independently of the 8-second `AUTH_RUNNER_TIMEOUT` credential-probe budget. The runner enforces a 600-second maximum.
  - `POST /v1/chat/completions` — OpenAI-compatible chat completions. `messages[].content` may be a plain string or an OpenAI-style content-part array. Text parts plus `image_url` / `input_image` parts are normalized and forwarded to the runner, which materializes image URLs or base64 `data:` URLs into real `codex exec --image` attachments. Non-streaming returns a standard `chat.completion` object. Streaming now emits SDK-compatible `chat.completion.chunk` SSE payloads with `choices[].delta.content` and a final `[DONE]`. `model` must be one of the shared supported Codex models returned by `/v1/models`; when omitted, the API resolves the default from the saved main config model and falls back to `versions.cdx_model`.
  - `POST /v1/responses` — minimal OpenAI-compatible Responses API compatibility adapter. Accepts `input` as a string, a bare content-part array, or a message-style array plus optional `instructions`, maps the request onto the backend chat flow, and returns a `response` object with `output[0].content[0].type="output_text"`. Text parts plus `image_url` / `input_image` parts are supported, including base64 `data:` URLs. `stream:true` sends the finished response as the API's event sequence (`response.created` … `response.completed` or `response.incomplete`, no `[DONE]`), with `: keepalive` comments every 15 s before it; a late failure is an `error` event. `previous_response_id`, `conversation`, a stored `prompt`, `background: true` and `item_reference` inputs return `400 unsupported_parameter`: this backend keeps no state. `model` uses the same strict allowlist and default-resolution behavior as chat completions.
  - `POST /v1/completions` — legacy text completions endpoint. `model` uses the same strict allowlist and default-resolution behavior as chat completions.
  - `POST /v1/embeddings` — placeholder endpoint; returns `501` / `not_implemented` against the current backend.
  - Function tools (`tools`, legacy `functions`, every `tool_choice`) work on every backend through the [gateway tool protocol](#client-tools-on-the-emulated-source-gateway-tool-protocol), and web search on the Codex and Claude backends ([Web search on `/v1`](#web-search-on-the-openai-wire)); other tool types return `400 tools_not_supported`. JSON output formats: [JSON output](#json-output-on-the-emulated-source). Streaming chat keeps a failure of the first 1.5 s as a normal HTTP error; after that it sends `: keepalive` SSE comments every 15 s while the backend works, and a later failure arrives as an `error` data frame without `[DONE]`. Codex Chat Completions reports `finish_reason: "stop"` when the runner observes a successful native turn with an agent reply. Missing stop evidence remains `null`.
  - `GET /v1/models` — lists the supported Codex model ids from the shared config/model allowlist used by the OpenAI-compatible API.
  - `GET /v1/models/{model}` — retrieves a single model object. Legacy aliases resolve to their current id; an empty or unknown id returns `404 model_not_found`.
  - `OPTIONS /v1/*` — CORS preflight for every OpenAI-compatible route; returns 204.
- Anthropic-compatible API: see the [Anthropic-compatible API](#anthropic-compatible-api) section below.
- `GET /wrapper/v2/config[?sig=1]` — signed per-host config JSON (or detached signature when `?sig=1`); ETag is the SHA256, `X-Config-Version` is the payload's `config_version` (a fingerprint of the served configuration, not the `hosts.config_version` counter; see `docs/wrapper-v2-architecture.md`).
  - The payload carries the decrypted host API key, never the at-rest SHA-256 lookup digest.
  - `engine_options.model_catalog` (`{default_model, models: [{model, efforts, session_efforts, default_effort, tier}]}`) mirrors the engine's model-defaults catalog for the bare-`cxx` launchpad; Claude's native session capabilities add `max` in `session_efforts`, including Opus/Sonnet 4.6 even though their persistent efforts stop at `high`. `tier` (additive, 1–5, also on `live_catalog_models`) is the model's fleet tier with the operator's placements (`model_tier_overrides`), the order the menu is sorted by; a single-engine launchpad places its model cross by it (`docs/terminal-design.md` §8). Older wrappers ignore it.
  - `wrapper.auto_update` is the host's effective setting (its per-host override, else the fleet default, which is on while `versions.auto_update_enabled` is unset); cxx keeps its only, nightly, maintenance cron from it ([host runtime policy](host-runtime-policy.md)).
  - `engine_options.silent` is the engine's fleet quiet flag (`cdx_silent`, `clx_silent`, `cgx_silent`, `ckx_silent`; only `cdx_silent` has an admin toggle) and `engine_options.admin_theme_hint` the stored `/admin/theme` value, `null` when none is stored (cxx then uses `auto`); both are read by `createWrapperConfigSettingsLoader` (`api/src/services/wrapper-config.ts`). Auth required and the requested engine must be enabled for the host.
  - The body is `{payload, signature, signatures}`; `signatures` lists one `{algo, value, kid, fingerprint}` per active key, oldest first.
  - `?sig=1&kid=<id>` or `?sig=1&fingerprint=<hex>` serves a named active key's detached signature instead of the primary's (`404 signing_key_not_found` when that key is not active, `422` when a selector is used without `sig=1`); the `x-signature*` headers always describe the signature actually served.
  - Every `/wrapper/v2/*` route takes the platform from `X-Wrapper-Platform: os-arch` when present, otherwise infers it from the user agent (default `linux-amd64`), and returns `503 wrapper_v2_unavailable` while no active wrapper signing key is configured.
- `GET /wrapper/v2/bin/cxx/{platform}/v:version/cxx` — the wrapper binary of one exact version. `{platform}` is `os-arch` (for example `linux-amd64`), the version segment is a literal `v` followed by the version, ETag = SHA256, and `Cache-Control: public, max-age=86400, immutable`. Auth required.
- `GET /wrapper/v2/ports/pfsense/:sha256.pkg` streams a retained FreeBSD package by lowercase 64-digit SHA-256. It requires host authentication, an active bakery signing key, and Codex enabled on the host and fleet. Missing packages return 404. The wrapper verifies the downloaded bytes against its embedded manifest.
- `GET /wrapper/v2/download/cxx/{platform}/v:version/cxx` — the same exact-version artifact as `/wrapper/v2/bin/...` (same validation, headers and 404s; never another version or platform). It exists for cxx 0.9.71–0.9.74 owners, which reach it through the communicator's 307 (see `GET /host/communicator/connect`) and fetch it over direct HTTPS because the path contains `/download`. Auth required.
- `POST /cron/check` — lightweight cron auto-update probe for the host-wide `cxx-managed` job (alias cron commands forward to the coordinator).
  - Requires host API key but intentionally skips normal host-status/IP/insecure-window gating; updates `last_cron_check` / `updated_at`, records the submitted `wrapper_version` of the engine when it is a cxx release above the stored one (never a lower one, which only `/cron/report` may set), so a host whose engine install fails still shows the cxx it runs (`client_version` is only compared here and is recorded by `/cron/report`), accepts an optional `probe: true` for callers that are not cron — a wrapper re-resolving its engine target on the way out of an interactive session asks the same question, and stamping `last_cron_check` for it would keep the field fresh on a host whose cron has been dead for weeks, so a probe skips that stamp and is otherwise identical, normalizes labeled client versions such as `codex-cli 0.130.0` before comparing them to fleet targets, and returns top-level client `action` (`disable|no_update|update`) plus target version/tag metadata.
  - Response also carries a nested common `wrapper` block (`action`, `target_version`, host-baked `sha256`, `url`) so cron can self-update `cxx` before attempting engine-client updates; v2 wrappers send `X-Wrapper-Platform: <os>-<arch>` so the response points at the matching platform artifact with its static checksum.
  - Date-versioned shell wrappers are unsupported: their date sorts above every release, so `/cron/check` offers them no wrapper update, but their interactive `/auth` self-update still downloads the plain `cxx` binary named in `versions.wrapper_url`, replaces itself with it, and then fails for lack of a signed config. Such hosts need a fresh install.
  - For backward compatibility the top-level `action` remains client-only, so a wrapper-only update returns `action:"no_update"` with `wrapper.action:"update"`.
  - The first upgraded legacy tick installs the one shared job and removes both `cdx-managed`/`clx-managed` system entries plus lines ending in an exact managed marker from every actual owner discovered in the standard cron spools.
  - Strictly validated spool filenames remain eligible when the static wrapper's Go `os/user` lookup cannot resolve NSS/SSSD accounts; config-owner/sudo/current/root safeguards still require lookup validation.
  - Privileged cleanup snapshots those crontabs and restores them all, while removing the new system entry, if any user or legacy-system cleanup step fails.
  - With `CXX_WRAPPER_ROLLOUT_ENABLED`, the `wrapper` target is gated per host by the staged cxx rollout (`services/wrapper-rollout.ts`): a host the rollout has not admitted yet, and that does not already run the new release, gets the release it was on (`from_version`, so `wrapper.action:"no_update"`).
  - The signed `/wrapper/v2/config` `wrapper` block applies the same gate, and the communicator updater applies a release only when both agree.
- `POST /cron/report` — cron auto-update completion report. Requires the same lightweight cron auth and at least one of `client_version` or `wrapper_version`; updates only supplied versions after a successful cron-managed update run. Select Claude, Grok or Kimi via body/query `engine` or `X-Engine` so only that engine's parallel version fields are updated; other engines and omitted values are preserved. Only actual version transitions write a `cron.update_reported` audit event, including the engine; unchanged reports still update contact/version state and publish `host.updated` to refresh the console.
Host resource sync (`/skills`, `/sync/bootstrap`) and cron routes resolve the same body/query/header engine hints as auth, including the `clx`, `cgx` and `ckx` user-agent aliases. Invalid, conflicting, or disabled-engine requests fail before resource writes. Shared Skill and instruction inheritance is unchanged.

- `GET /skills` — list registered skills (`slug`, `sha256`, `manifest_sha256`, `display_name`, `description`, `updated_at`, optional `deleted_at`, `managed`, `allow_implicit_invocation`) plus canonical `uri` / `canonical_uri` (`skill://{slug}`) and nullable provenance (`source_type`, `source_repository`, `source_path`, `source_revision`, `source_license`, `bundle_sha256`). For imported skills, `sha256` is the complete bundle digest while `manifest_sha256` remains the raw manifest digest. Auth required. This route remains available for inventory/admin-adjacent clients, but cdx reads Skill content through MCP resources instead of local sync. The code-managed `afk` and `skill-manager` Skills are always present.
- `POST /claude/usage/report` — host API key auth. The clx wrapper's fleet-owned statusLine command pushes what Claude Code's own `rate_limits` payload just reported for the account: optional `five_hour`/`seven_day` objects (`used_percent`, `resets_at`), optional `source` (defaults `statusline`; `headless` for a `claude -p` run's own `rate_limit_event` lines). Push is the normal path: a running session's statusline is the reading. The one server-side read is the idle account after a reset ([Claude usage read after a reset](#claude-usage-read-after-a-reset)); it is never triggered by a report. A report carrying neither window is accepted (`200 {status:"ignored"}`) but stored nowhere, so a stale/absent reading never blanks out the last known one. A window is taken only when it can describe the window running now: `used_percent` is a number of at least 0 (above 100 is stored as 100) and `resets_at`, when sent, is a timestamp ahead of the server clock by no more than the window's length (5 h or 7 d, plus 10 min of clock tolerance). Any other window is left out, including one whose reset already passed (an idle session keeps displaying it); a report left with no window answers `200 {status:"ignored", reason:"no_current_window"}`. The account comes from a live lease of the reporting host, never from the number in the report: with `session_id` it is that session's binding (`404` for a session this host does not hold; an `account_id` that differs answers `200 {status:"ignored", reason:"stale_account"}`); with only `account_id` the host must hold a live lease on that account or the account must be the engine's only one, otherwise `200 {status:"ignored", reason:"session_required"}`; with neither the reading stays unattributed. An insecure host needs its open window (`423 insecure_pending` otherwise; the report is treated as unattended and never opens an approval request). Like the heartbeat of the same running session, an admitted report slides the open window. Publishes `claude.usage.updated` on a stored report. A stored report answers `{status:"ok"}` plus, when the pace cache holds one, `pace: {statusline, computed_at}` for the statusline ([Quota pace](#quota-pace)).
- `POST /claude/banked-resets/report` — host API key auth. The clx wrapper files Claude's banked usage-limit resets (the `cedar_ember` block, grant ids hashed) for the session's account; same gates and attribution as `POST /claude/usage/report`. See [Banked resets](#banked-resets-claude).
- The `agents` block of `POST /sync/bootstrap` — the served agent document (`AGENTS.md` for Codex, `CLAUDE.md` for Claude). Optional `sha256` supports unchanged responses. Every render replaces a mandatory `cxx:managed-policy` prefix containing Fleet Identity, precedence/safety floor (with the advance-consent sentence where the posture grants something), Hard Stop Lines, Standing Authorizations, Address Form and, while Agent Messaging or the Git Director is on, the Work lanes (section `work_lanes`: read-only, changing and child lanes; same text on all four engines), then preserves the canonical base, then replaces the `cxx:managed-features` suffix in fixed Skills, Memory, Projects, BrowserOS, Secrets, API keys in chat, Agent Messaging, Git Director, File Transfer order (a module that is off contributes no block and reports its section absent). Response metadata exposes combined `managed_sha256`, separate `policy_sha256` / nullable `features_sha256`, and mandatory section diagnostics alongside the capability sections. Feature blocks carry triggers, invariants and tool names only; Wake/Cron, Watchdog, Conference and Planned reboot procedure lives in the managed `#wake-cron`, `#watchdog`, `#conference` and `#reboot-safe` Skills, named by a "Read first" pointer table in the Agent Messaging block. While Skills are served to the host, the rare messaging cases (groups, operator questions, helpers, insecure window, scope rooms, room rounds) and claim cases (waiting or refused claims, `claim_connection_required`, own or stale claims) live in the managed `#messaging` and `#claims` Skills and get a row each (guidance M3, 2026-12-16); the fleet flags `versions.guidance_messaging_inline` and `versions.guidance_claims_inline` (default off; `POST /admin/guidance/messaging-inline` / `POST /admin/guidance/claims-inline`, no console switch yet) put a family's sentences back inline, as does a host without served Skills. Static policy modules carry craft only: anything a posture axis grants, asks for or forbids is said once, by the axis. Codex and MCP-enabled Claude Skill guidance makes MCP authoritative for fleet Skill content without overriding higher-level built-in/system Skill requirements; Memory and Secrets retain their safe read/write contracts. The served digest covers all three layers while `base_sha256` remains the canonical body digest. Missing canonical content preserves an existing local document, and per-host overrides still take precedence. When the host has extra instructions (`hosts.agents_extra`, set through `PUT /admin/hosts/{id}/agents-extra`), they are appended after everything else under `## Host-specific instructions (<fqdn>)`, for Codex, Claude, Grok and Kimi alike and independent of the generation mode; the served `sha256`/`size_bytes` cover them, the response gains `host_instructions_sha256` (digest of the trimmed text), and `base_sha256` / `managed_sha256` are unchanged. Without them the response is byte-identical to before and carries no `host_instructions_sha256`. The admin previews (`GET`/`POST /admin/agents/render`) include the same suffix.
- The `config` block of `POST /sync/bootstrap` — the selected engine's canonical config template, baked into a per-host Codex `config.toml` or Claude JSON config using the authenticated host context. A missing engine-specific template returns `status:missing`; Claude never inherits Codex settings. The Claude `/sync/bootstrap` settings partial remains the preferred native deep-merge path. Optional body fields `username` and `home` allow the server to append a trusted project stanza (`[projects."<home>"] trust_level = "trusted"`) to silence Codex trust warnings for the calling user. Managed MCP uses `cxx communicator mcp <engine>` for supported wrapper releases (0.9.71+), otherwise native HTTP. `X-Wrapper-Version` describes the running caller for this render; it overrides the selected engine's last stored report without persisting it or changing authentication. Missing headers retain stored-version compatibility. The same rule applies to `/sync/bootstrap` config and Claude settings, including the first sync before `/cron/report`. For a Codex host whose reported `client_version` is 0.156.1 or newer (or unreported), profiles are not rendered as `[profiles.*]` tables — that layout makes `codex --profile <name>` fail with "failed to load configuration" — but returned as a `profiles: [{name, sha256, content}]` list beside the body, one `<name>.config.toml` layer each (names limited to `[A-Za-z0-9_-]{1,64}`). The list rides every reply, including `unchanged`, and is repeated under `data`; the key is absent for older Codex builds (which keep the tables) and for Claude. The same object is returned as `config` by `POST /sync/bootstrap`.
  ```toml
  [mcp_servers.cdx]
  url = "{base_url}/mcp"
  http_headers = { Authorization = "Bearer {host_api_key}" }
  startup_timeout_sec = 30
  ```
  The baked config may include top-level `model_provider` and `local_provider` keys when set in the admin config builder.
  Secure hosts receive the managed MCP `Authorization` header backed by the host API key. Insecure hosts instead receive a short-lived MCP bearer token so the effective `${CODEX_HOME:-~/.codex}/config.toml` does not persist a reusable host credential between runs. A successfully injected Codex MCP entry also adds `[[skills.config]]` with `name = "skill-creator"` and `enabled = false`; this exact-name selector removes the competing local/system workflow without assuming a `CODEX_HOME` path. MCP-disabled/unavailable renders and Claude settings do not contain it. When `hosts.browseros_mcp_enabled=true` on a Codex host, the baked TOML also includes `[mcp_servers.browseros]` with `url = "http://127.0.0.1:9000/mcp"` and `startup_timeout_sec = 30`; this is never fleet-wide and is not injected for Claude. Fleet model defaults selected through `/admin/model-defaults/codex` are stored as the canonical `model` / `model_reasoning_effort` keys. When `hosts.model_override` / `hosts.reasoning_effort_override` are set, the baked config overrides those keys so the effective file matches the host’s defaults.
  Optional body `sha256` (64-hex) lets the server return `status:unchanged` without echoing the file. Response includes `status` (`updated` | `unchanged` | `missing`), baked `sha256`, `base_sha256` (template sha), `updated_at`, `size_bytes`, and `content` when updated. When `status=missing`, cdx should delete the effective `${CODEX_HOME:-~/.codex}/config.toml`.
- Knowledge for hosts (projects, host memory, shared memory) is **MCP-only**. Hosts have no REST mirror for them; the tool arguments live in `docs/MCP.md` and the semantics below are carried by the MCP tools of the same name. The admin session surface (`/admin/projects*`, `/admin/mcp/*`, `/admin/shared-memories*`) is unchanged.
- Projects module (MCP `project_*` tools and `project://{slug}` resources; the non-board tools are registered unconditionally, see `docs/MCP.md`):
  - `project_list` returns `{ projects: [...] }` where each summary includes `slug`, `title`, `name`, `description`, `about`, `latest_seq`, `created_at`, and `updated_at`. The tool applies the compact form by default (`about` dropped for `about_bytes` and `about_omitted:true`, `description` clipped to 500 characters; `include_about: true` embeds the document again) because one project's `about` can be tens of kilobytes.
  - `project_create` — `slug` (required), optional `about` object, optional `roster_markdown` or `agents_markdown`; returns the full project detail payload. `board_template` accepts `software` (the default seven lanes) or `migration` (`backlog → discovery → plan → cutover → verify → done`, plus `blocked`). A template provisions the board eagerly at create time, because `ensureBoard` is otherwise lazy and the choice would have nowhere to wait; an unknown name is a 422 listing the valid ones. A slug that is already taken, archived projects included, is a 409 with code `project_slug_taken`, the same code the console's `POST /admin/projects` answers. A slug that names no project is a 404 `Project not found` with code `project_not_found` on every project tool, as on the console's project routes.
  - `project_detail` — full shared state: `project` (summary/counts/seq), `notes`, `todos`, `files`, `feedback`, `memories`, and `recent_changes`.
  - `project_summary` — lean orientation payload and the documented first call: `project`, `about`, `roster_markdown`, `latest_seq`, `counts` (adds `files_bytes`, `feedback_by_type`, `feedback_by_status`), `board` (compact column/open-card/your-claims block, `status: "disabled"` when the board module is off, and read-only — it never renews a claim), `files` as metadata only (no `content`), `recent_notes` and `recent_changes` as previews, `recent_memories`, managed `skill`/`instructions`/`quickstart`, and `routes`. `project_bootstrap` inlines whole file bodies and is the explicit full-dump tool.
  - `project_bootstrap` — compact context payload: `project`, `about`, `roster_markdown`, `latest_seq`, `counts`, `recent_notes`, `recent_todos`, `recent_files`, `recent_memories`, `recent_changes`, managed `skill` metadata (`slug`, canonical `uri`), native `instructions`, native `quickstart`, and `routes`. `recent_memories` is capped at 8 and carries previews only (`preview`, `content_length`, no `content`), unlike `recent_files` which inlines full content. The embedded guidance is project-only for CoCo shared handoffs and points durable shared memory at `project_memory_*`, warning that `memory://...` remains host-scoped.
  - `project_update` — `slug` plus `about` (merged by default; `replace:true` replaces) and/or `roster_markdown`.
  - `project_archive` / `project_unarchive` — optional `{reason}`; returns `{ project, archived_at, status }` where `status` is `archived`/`unarchived` or `unchanged`. Archiving writes `coord_projects.archived_at`, which removes the project from `project_list` (unless `include_archived` is set) and from the MCP resource catalogue; the project stays readable and writable by slug, and `project_create` still refuses to reuse the slug.
  - `project_changes` — optional `since` (normalized `>=0`); returns `{ project, since, latest_seq, changes[] }`.
  - Notes: `project_notes` (lean listing), `project_note_upsert` (create when no `id`, update otherwise; `header` + `body` required), `project_note_delete` (returns `{ project, deleted:id }`).
  - Todos: `project_todo_create`, `project_todo_update`, `project_todo_done`, `project_todo_undone`. Create/update require `title`; todo payloads include boolean `done` and optional `done_at`.
  - Files: `project_files` (metadata listing), `project_file_read`, `project_file_upsert`, `project_file_delete`. Upsert requires `stored_name` (or `name`) plus `content`; optional `description` and `mime_type`. Returned file payloads include `content`, `content_sha256`, `size_bytes`, `created_at`, and `updated_at`.
  - Feedback: `project_feedback_create`, `project_feedback_list`, `project_feedback_update`. Create requires `type` (`bug|feature|note|issue|test`), `title`, and `body`; new entries start with `status:"open"`. Update patches only the fields it is given — `status` (`open|acknowledged|resolved|dismissed`), `type`, `title`, `body` — and rejects an empty patch.
  - Memories: `project_memory_upsert`, `project_memory_get`, `project_memory_replace`, `project_memory_list`, `project_memory_search`, `project_memory_delete`. Project-scoped and visible from every host, unlike `memory_*` below. Upsert requires a string `key` (`^[A-Za-z0-9._:-]+$`, ≤128 chars, never auto-generated) plus string `content` (≤32k; numbers are not coerced); optional `metadata` object and `tags` (an array of ≤32 strings, ≤64 chars each), validated exactly like `memory_store` and the admin console. Status: `created` | `updated` | `unchanged` — an `unchanged` re-store writes nothing and records no event. Get returns `memory.sha256`. Replace takes `slug`, `key`, `old_text`, `new_text` (empty to remove the selected text), and `expected_sha256` from Get. It updates exactly one occurrence under a digest check, preserves tags and metadata, and returns `{project,id,status,replacements,sha256}` without the body. A changed digest returns `409 project_memory_conflict`; zero or overlapping/repeated matches return validation errors. A no-op returns `unchanged` with zero writes. The listing returns previews (`preview`, `content_length`) unless `include_content=true`; `limit` caps at 500. Search accepts an optional `query` (omit for a recency listing), optional `tags` (AND-filtered), and `limit` (≤100, default 20). It matches whole words, accents and case ignored. Deletes are hard; `source_host_id` attributes each write, and every mutation appends to the project event log. No `coco*` reservation applies here — that reservation exists to redirect callers to this surface.
  - Changelog: `project_changelog_append`, `project_changelog_update`, `project_changelog_delete`, `project_changelog_list`, `project_changelog_search`, listed only while the fleet switch is on — see [Project changelog](#project-changelog).
- Host memory (`memory_*` tools; host API key auth, or short-lived insecure-host MCP bearer auth) remains host-scoped and is not valid for CoCo cross-server handoffs — use the project memories above for coordination state tied to a workstream, or the shared memories below for fleet-wide reference documents:
  - `memory_store` — `content` (required string, ≤32k chars; a non-string is rejected, not coerced), optional `id`/`memory_id`/`key` (slug/UUID; generated when omitted), optional `metadata` (object), optional `tags` (up to 32 strings, ≤64 chars each). Status: `created` | `updated` | `unchanged`; echoes `memory` (`id`, `content`, `metadata`, `tags`, nullable `summary`, `created_at`, `updated_at`). The API never generates `summary`: a write keeps whatever summary the row already holds, and a new row starts with `null`. Served agent documents never enumerate these rows or summaries. Keys matching `^coco(?:$|[._:-])` are reserved and rejected so CoCo shared handoffs must go through Projects.
  - `memory_retrieve` — `id`|`memory_id`|`key` (required). Returns `status:found|missing` plus `memory` when present. Reserved `coco*` keys are rejected.
  - `memory_search` — `query`/`q` (string; empty lists recent), optional `limit` (1–100, default 20), optional `tags` (filter requires all provided tags). Matches are ranked by MySQL full‑text score when `query` is set; response includes `matches` with `score` (nullable) and full `memory` payloads.
  - `memory_delete` — `id`|`memory_id`|`key` (required). Returns `status:deleted|missing`. Reserved `coco*` keys are rejected.
- Shared memories (`shared_memory_*` tools; host API key auth and the same IP rules) are the fleet-wide corpus: one row per `slug`, readable and writable from every host and engine, and scoped to neither host nor project. `source_host_id`/`source_engine` record who wrote last but never filter reads. Documents run to 1 MiB and are chunked for retrieval, so listings and searches return previews and passages rather than bodies. No `^coco` key reservation applies here:
  - `shared_memory_list` — the discovery entry point; needs no query. Optional `prefix` (slug prefix), optional `tags` (AND-filtered), optional `limit` (1–200, default 50, clamped to 20 when `include_content` is set — bodies run to 1 MiB each), `offset`, `include_content` (default false). Returns `count`, `total` (live documents), `scanned_all` (false when the 2000-document scan cap was hit before filtering finished), and `memories` — each with `slug`, `title`, `summary`, `tags`, `metadata`, `content_length`, `chunk_count`, `revision`, `sha256`, `uri` (`shared://{slug}`), `source_host_id`, `source_engine`, timestamps, and a whitespace-collapsed `preview` (the summary when set, else the body).
  - `shared_memory_search` — `query` (empty falls back to a recency listing rather than erroring), optional `tags` (AND-filtered), optional `mode` (`chunks` default, or `documents`), optional `limit` (1–50, default 10). Ranked by how often and how exclusively a passage (its text, headings, title and tags) holds the query's words; whole words match, accents and case are ignored. `chunks` mode returns one entry per passage (`slug`, `title`, `uri` `shared://{slug}#{ordinal}`, `chunk`, `heading`, `excerpt` windowed around the match, `score`, `char_start`, `char_end`); `documents` mode returns one entry per document with its best `score` and up to three `hits`.
  - `shared_memory_read` — `slug` (required), optional `max_chars` (default 32000, up to 1048576), optional `offset`, optional `chunk` or `from_chunk`/`to_chunk`. Returns `status` (`found` | `missing`), `memory` metadata, a bounded `content` window, plus `offset`, `returned_chars`, `truncated`, `next_offset`, and `chunk_range` — enough to walk a 1 MiB document without ever holding all of it.
  - `shared_memory_write` — `slug` (required, `^[a-z0-9][a-z0-9._:-]*$`, ≤160 chars, lower-cased on write), `content` (required, ≤1048576 chars), optional `title` (≤255, defaults to the slug), `summary` (≤1000), `metadata` (object), `tags` (≤32, ≤64 chars each), `engine` (provenance only), and `expected_sha256`. When `expected_sha256` is supplied and does not match the stored digest the write is rejected with `409 shared_memory_conflict` instead of clobbering a concurrent writer. The digest check and complete replacement run under the same per-slug database lock used by append, so distinct concurrent replacements from one digest cannot both succeed; writes without a digest retain last-writer-wins semantics. Status: `created` | `updated` | `unchanged` — an `unchanged` re-store writes nothing and burns no revision.
  - `shared_memory_append` — `slug` and `content` (required), optional `heading` (rendered as an `## ` block), `separator` (default `\n\n`), `title`, `summary`, `tags`, `metadata`, `engine`. Creates the document when the slug is absent. This is the multi-writer-safe path: two agents appending concurrently both keep their text, where a read-modify-write pair would silently drop one. Tags are unioned, not replaced. Status: `created` | `appended` | `unchanged`, plus `appended_chars`.
  - `shared_memory_delete` — soft-deletes the document and drops its chunks; the slug stays reserved and a later write revives it. Returns `status` (`deleted` | `missing`).
- `GET /mcp` — transport probe; returns 405 with `Allow: POST`.
- `POST /mcp` — the JSON-RPC 2.0 transport itself (single call or batch).
  - The host passes the same decision as on `/auth` before dispatch; refusals are 401 `ip_mismatch` / `reverse_dns_failed` / `host_expired` and, for an insecure host without an open window or an unexpired MCP session token, 423 `insecure_window_closed` ([Security](SECURITY.md)).
  - Methods include `initialize`, `tools/list`, `tools/call`, and resource operations; dotted/snake_case method aliases are not accepted.
  - `initialize` returns server-wide instructions requiring clients to inspect deferred catalogs rather than infer tool absence and to probe secrets capability through read-only `secret_list`.
  - Skill reads honor `X-Engine`; host `skill_store`/`skill_delete` mutate only shared authored Skills and reject managed/source-owned rows.
  - Resource methods are `resources/templates/list`, `resources/list`, `resources/read`, `resources/create`, `resources/update` and `resources/delete`; the removed aliases were the dotted and snake_case forms (`tools.call`, `call_tool`, ...).
  - `tools/call` arguments are checked against the tool's advertised `inputSchema`; a refusal is an `isError` text result `Invalid params: '<field>' …`.
  - `MCP_SCHEMA_ENFORCE` (env, default off) decides how strictly: off, only the checks older than the full validator refuse and every stricter violation of a call is logged, once per process per tool, field and keyword (tool, field, keyword, value type; never the value), and accepted; on, every advertised keyword refuses.
  - An optional field sent as `null` counts as absent unless its type includes `null` ([MCP](MCP.md)).
  - MCP domain failures retain `isError:true`, JSON text `{error:{message,code,type,...safe_details}}` and matching `structuredContent`.
  - An unexpected exception answers `code: server_error` with a fixed message and `request_id` (the response's `X-Request-Id`); its text goes only to the API log, under the same id.
  - `skill_store` creates, fully replaces or revives a shared `engine:null` manifest from `{slug, manifest, display_name?, description?, files?}`; `files` (relative path → UTF-8 text, wrapper-safe paths without control characters or whitespace around a segment, ≤256 files, ≤512 KiB each, ≤4 MiB together) replaces the support-file set in `skill_files` (`{}` clears it, omitted keeps it), sets `bundle_sha256` over `SKILL.md` plus the files, and makes them readable as `skill://{slug}/<path>` and part of the native Skill bundle; the result's `sha256` is then the bundle digest beside `manifest_sha256`.
  - `skill_delete` soft-deletes by slug; both are last-writer-wins and attributed to the host.
  - The managed `skill-manager` Skill documents the retrieve-before/write/verify-after flow.
- Streamable HTTP MCP endpoint (`/mcp`, protocol `2025-03-26`) authenticates in `resolveHost()` (`api/src/routes/mcp/index.ts`): the presented credential is first checked as a short-lived MCP session token (`McpSessionService.verify`) and otherwise resolved as a host API key (`app.resolveHostFromKey`), after which non-`active` hosts are rejected.
  - A session token row names only its host, so every host API-key rotation (admin re-register and CLI/host registration, owner and SQL paths) deletes that host's MCP session tokens in the same transition that fences its bridges and relays; the re-rendered managed config carries a freshly minted token.
  - It advertises host-safe `memory_*`, `shared_memory_*`, `skill_list`, `skill_retrieve`, `skill_store`, `skill_delete`, `resource_*`, `project_*` (including the deprecated board adapters `project_board_list` / `project_card_*`), `board_*`, `question_*` and `inbox_*` while the board is on, `secret_*`, `git_*`, and `transfer_*` tools; `docs/MCP.md` is the per-tool catalog.
  - `skill_list` accepts optional `query` (case-insensitive substring over slug, display name, description) and `compact: true` (only `slug`, `display_name`, `sha256`, `allow_implicit_invocation`, `uri` per entry); no arguments keeps the full listing.
  - `shared_memory_replace` (`slug` and `expected_sha256` required; optional `old_text` + `new_text` as a pair, `new_text` may be empty; optional `title`, `summary`, `tags`) applies one exact, unique text replacement and/or new labels server-side and persists it through the `shared_memory_write` path (same owner command, digest check, size limit, revision/restore ledger and audit entry); without the text pair it is a label-only change that leaves the body and `memory.sha256` unchanged. `expected_sha256` covers the body only, not the labels. Unsupplied labels and `metadata` are kept; `tags` replaces the list.
  - `old_text` matching zero or several times, half a text pair or nothing to change is a 422, a stale digest a `shared_memory_conflict`; the result carries `replacements` (1 or 0).
  - The module-gated families stay listed while their module is off and answer `status:"disabled"` from their list/probe tool, so an agent can tell "off" from "empty".
  - Coordinator filesystem helpers (`fs_*`) remain operator-only and are neither exposed nor dispatchable to host callers. Tool names use underscores to satisfy `^[a-zA-Z0-9_-]+$`.
  - MCP resources: `resources/templates/list` returns templates `memory_by_id` (`uriTemplate: memory://{id}`), `memory_store` (`uriTemplate: memory://{scope}:{name}`), `skill_manifest` (`uriTemplate: skill://{slug}`), `skill_file` (`uriTemplate: skill://{slug}/{path}`), and `shared_memory` (`uriTemplate: shared://{slug}`); when the Projects module is enabled it also returns `project_bootstrap` (`uriTemplate: project://{slug}`). `resources/list` enumerates recent memories for the calling host (up to 20), the 50 most recently updated shared memories as `shared://{slug}` markdown resources, canonical Skills as `skill://{slug}` markdown resources, up to 128 support files per source-owned skill as `skill://{slug}/{path}`, and, when enabled, active shared projects as `project://{slug}` resources. A manifest with `disable-model-invocation: true` is described as `[Explicit user invocation only]`; this policy is not silently widened by import. `resources/read` fetches a single memory as `text/plain` when given `uri=memory://{id}`, a shared memory body as `text/markdown` when given `uri=shared://{slug}`, a Skill manifest as `text/markdown` when given `uri=skill://{slug}`, an exact support file when given `uri=skill://{slug}/{path}`, or a project bootstrap JSON document when given `uri=project://{slug}`. Bundled manifests receive a read-time note pointing relative references at the MCP file URI and warning that bundled scripts are reference text, not execution authority. `resources/create`/`update`/`delete` accept `shared://{slug}` as well, though that path carries only text. Existing shared documents require a complete offset-zero read with one stable digest and `expected_sha256` before either whole-body resource replacement, while delete is reserved for a wholly invalid or superseded record. `shared_memory_write` remains the full-fidelity surface and the only one that records an engine. CoCo coordination state still lives only in project resources.
- `GET /versions` — version snapshot (no auth; `503 api_disabled` while the `api_disabled` flag is set). Keys: `client_version`, `client_version_override`, `client_version_enforce_exact`, `client_version_fetched_at`, `wrapper_version`, `wrapper_sha256`, `wrapper_url`, `runner_state`, `api_disabled`, `auto_update_enabled`, `cdx_silent`, `clx_silent`, `cgx_silent`, `agent_messaging_enabled`, `fleet_disabled_engines`, `installation_id`, `engine`, `api_version`, `min_api`.
  - Optional query `engine` or `X-Engine` selects Codex, Claude, Grok, or Kimi (Codex by default); invalid or conflicting hints return `422`.
  - The envelope `data` is the selected engine's `VersionSnapshot` of `api/src/services/version-snapshot.ts`, as codified in `versions.schema.json`.
  - `api_version` and `min_api` are integers: the communicator API level this server speaks and its effective minimum (see [Communicator API level](#communicator-api-level)); older clients ignore them.
  - `fleet_disabled_engines` lists the engines switched off fleet-wide (see [Engine master switches](#engine-master-switches)).
  - Claude client targets never inherit legacy unsuffixed Codex version rows; absent Claude policy yields `client_version:null` until a Claude target is configured.
  - Wrapper metadata comes from the v2 `BinaryRegistry` (canonical platform `linux-amd64` under `storage/wrapper/v2/bin/cxx/linux-amd64/v<version>/cxx`); clients cannot publish.
  - The fleet target has an internal minimum floor of `0.125.0`; `client_version_enforce_exact=true` means an admin pinned an above-floor version that wrappers should match exactly, while `false` means the target is floor-only and wrappers must not downgrade to meet it.
  - `auto_update_enabled` is the fleet default on this public endpoint (on while unset); host-authenticated auth, sync, and cron responses apply the host override (`null` inherits, `0` disables, `1` enables).
  - It controls background binary updates for all four engines; launches never install inline.
  - `client_version_fetched_at` is when the upstream release metadata behind an aliased (`latest`/`auto`) target was last fetched, or `null` when the target is an explicit pin that never consults that cache; the cache has a one-hour TTL and, when an upstream fetch fails, the expired value keeps being served rather than breaking updates — so an old `client_version_fetched_at` is the signal that the fleet is being handed a stale target. The response is the usual `{status:"ok", data:{...}}` envelope.
- `GET /healthz` — unauthenticated liveness probe: `{ok:true, ts}`.
- `GET /readyz` — unauthenticated derived readiness probe; returns 503 until migrations, runner health (the auth runner's own `/health`, never a stored credential's verdict: an expired login does not make the installation unready; while that check fails, a `/readyz` request starts one background `/health` probe at most every 15 s and answers from the stored result without waiting, so a repaired runner clears on a later poll without an API restart), encrypted signer, complete version-specific wrapper matrix (five platforms: linux and darwin on amd64 and arm64, freebsd-amd64), and Public Base URL checks pass. `/healthz` remains liveness-only.
- `GET /admin/setup/status` — public only before the first admin exists, then session-gated; returns secret-free readiness (the `database` check is a live `SELECT 1`; when it fails every other database read is skipped and reported instead of 500ing), `configured_engines`, `default_engines` (the wizard's engine answer, which may be empty ("no engines yet", so no `auth_<engine>` action); `configured_engines` only while the wizard has not asked; drives the `auth_<engine>` next actions), verified canonical-auth presence (`canonical_auth.<engine>`: the engine's pool, i.e. a verified accountless head or a verified payload on any enabled provider account — the same view as `GET /admin/runner`), the engine's credential state in that pool (`credentials.<engine>`: `verified` — the same as `canonical_auth` true; `pending` — stored and waiting for its first check; `failed` — none verified or waiting and one failed its check, so it needs a new sign-in; `none` — nothing stored on an enabled account), the auth runner's health per engine (`runner_health.<engine>`: `ok` / `fail` from its last `/health` probe, `unconfigured` without `AUTH_RUNNER_URL` and `AUTH_RUNNER_SHARED_SECRET`, `null` before the first probe), host/sync counts, warnings (the browser-origin mismatch, which names its fix, and the open first-owner claim; record limits are only the non-critical check `capacity`, which never affects `setup_complete` or `/readyz`), and next actions (`auth_<engine>`…, `fleet_defaults` — complete once a Codex `client_config_documents` row exists, links `/admin/setup?step=defaults` — then `first_host` and `server_cleanup` — complete while automatic server cleanup is on, links `/admin/settings?group=retention`).
- The `runner` check passes when the runner is configured and its last `/health` probe was healthy for every engine the fleet runs (the wizard's engine answer, else `DEFAULT_HOST_ENGINES`, minus engines switched off fleet-wide). It reads `runner_health[_<engine>]`, written at boot and by `POST /admin/setup/runner-health`; a credential that failed its check never fails it.
- `POST /admin/setup/runner-health` — "Check again" on the Infrastructure step: probes the auth runner's `/health` now, records `runner_health[_<engine>]` for every engine, and answers with the same body as `GET /admin/setup/status`. Only the runner's health is probed; no credential is sent or verified. Same visibility rule as `/admin/setup/status`; concurrent calls share one probe.
- `POST /admin/setup/owner` — serialized one-time empty-install claim; creates a fixed active owner and returns an authenticated session cookie. Later claims return `409 first_owner_claimed`.
- `GET /admin/setup/wizard` — first-run wizard progress (`completed_at`, `dismissed_at`, `last_step`, `engines`); same visibility rule as `/admin/setup/status`, and mirrored there as `wizard`.
- `POST /admin/setup/wizard` — merge-update of that blob (`last_step?`, `engines?`, `completed?`, `dismissed?`). Stored in the `versions` K/V table without publishing `settings.changed`, because step position is not a setting anything should react to. Separate from `setup_complete`, which covers only infrastructure and the owner claim and therefore goes true at step two of nine.

Auth verification worker: when `AUTH_RUNNER_URL` is configured, the API starts a deadline-driven background verifier on boot; it wakes when a canonical credential changes or a re-check falls due. It re-probes the latest Codex, Claude, Grok, and Kimi canonical payloads (Grok through the metadata-only `/verify-grok` probe, never spending its refresh token) on a dynamic schedule — the re-check interval equals the credential's proven-good age, clamped between `AUTH_RUNNER_VERIFY_TTL_SECONDS` (default 900) and `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` (default 21600); successful gateway execs count as proof and advance the clock without a probe — records `verification_state`, and updates per-engine runner telemetry without making wrapper startup wait on the runner. Runner failures are logged/surfaced and do not block `/auth` retrieve, but every canonical-auth-changing upload, including admin and seed uploads, requires a configured, reachable runner and a positive live verdict. The credential verdict of the engine's primary head is recorded in `runner_state` / `runner_state_claude` / `runner_state_grok` / `runner_state_kimi` (`ok|fail`) with timestamps `runner_last_ok`, `runner_last_fail`, `runner_last_check` and their suffixed equivalents; only the worker, the manual run and gateway traffic write them. The runner service's own health is separate: boot and `POST /admin/setup/runner-health` probe its `/health` and record `runner_health` / `runner_health_<engine>` (`ok|fail`), which the setup `runner` check and `/readyz` read.

## Installer

- `GET /install/{token}` — credential-free preflight launcher for a pre-registered host's single-use installer; it consumes nothing. Every token/host gate below runs (errors as for the claim), then it returns a small POSIX script without the API key that checks `python3`, `curl`, and a writable bin root (or `sudo -n`). On macOS it also refuses the Xcode Command Line Tools `python3` stub (without running it) and a `python3` that does not start, and a Rosetta-translated shell on Apple Silicon selects the `darwin-arm64` build. A Claude assignment on pfSense or other FreeBSD is refused with "Claude Code is not available on pfSense|FreeBSD". A failed check prints the fix, states that the installer was not consumed, and exits 1 without contacting the server again, so the same command can simply be re-run. Once the checks pass it claims the installer with `POST` to the URL it was fetched from (`curl -fsSL -X POST`, honouring `CODEX_INSTALL_CURL_INSECURE`), writes the result to a `mktemp` file (0600, removed on exit), runs it with `sh`, and exits with its status.
- `POST /install/{token}` — claims the single-use installer: re-runs every gate, atomically marks the token used (`WHERE used_at IS NULL`, so concurrent claims serve one script), logs `install.v2.token.consume`, and emits the full installer script. Tokens minted via `/admin/hosts/register` or `/admin/hosts/{id}/installer` (one pending token per host; issuing a new one deletes prior pending tokens), expire after a TTL fixed at 1800s in the API (no env knob), and embed the resolved public base URL (from token metadata, `PUBLIC_BASE_URL`, or trusted forwarded Host/proto) plus the API key/FQDN into the selected installer mode. Registering an existing FQDN rotates the API key; the host-detail mint endpoint reuses the current encrypted key. The installer fetches all enabled configs first and requires identical common version/SHA metadata, installs one `cxx`, and atomically replaces legacy regular wrappers with relative `cdx`/`clx` aliases for enabled engines. Claude-capable modes preflight Node.js/npm: supported package managers provide Node, a pinned Corepack npm 10.9.2 shim is preferred when npm is absent, and the OS npm package is the fallback. Before printing its header it preflights `python3`, `curl`, and a writable bin root (or `sudo -n`), printing one failure line with the fix for each and exiting 1. It invokes the host-wide `cxx cron install` and `cxx cron run --minimal` paths exactly once each, then runs one non-fatal `cdx`/`clx --allow-concurrent-sync sync </dev/null` per enabled engine (bounded by `timeout 60` when available; a failure is a warning with the retry command, never `INCOMPLETE`). An engine listed in the signed configs' `host.fleet_disabled_engines` (master switch off) is reported as `suspended fleet-wide (skipped)`: its CLI check and sync are skipped, it gets no start hint, and `READY` names it as kept until the switch is back on. It prints `READY` only after `cxx`, every requested CLI that is not suspended, and cron setup verify; otherwise it prints `INCOMPLETE`, names direct retry commands (`cdx cron install` / `cdx cron run`, `clx` on Claude-only hosts), and exits non-zero. It never auto-launches an interactive engine. For hosts with `curl_insecure=true`, internal downloads default to `curl -k`; the copied command also includes `curl -k` plus `CODEX_INSTALL_CURL_INSECURE=1`. Consuming a token (the `POST`) publishes `host.updated` (`{id, fqdn, engine}`). Claiming never changes the host's IP binding (`ip4`/`ip6`): releasing it stays an operator action (`POST /admin/hosts/{id}/release-ip-binding`). When the binding would refuse a host request from the claiming address — by the same rule `401 ip_mismatch` enforces: something is bound, the address is not the bound one of its family, roaming is off, no insecure window is open and the address is outside `AUTH_RUNNER_BYPASS_SUBNETS` — the script embeds only that address and its family, never the bound ones, and prints an `IP binding` warning after its header and again under `READY`/`INCOMPLETE`: the address the server saw and both remedies, **Release IP binding** for a host that moved and roaming (**Allow IP changes**) for a source address that changes by design. The server logs the claim with host id, FQDN, seen and bound addresses (`installer claimed from an address the host IP binding refuses`). Without a refusal the script is unchanged. The `GET` launcher carries no such warning. On both methods, used/expired/missing tokens and build failures return HTTP 200 with `X-Installer-Error: <code>` (`installer_not_found`, `installer_used`, `installer_expired`, `installer_host_missing`, `installer_base_url_invalid`, `installer_build_failed`) and a script that prints the message to stderr and exits 1, so `curl -fsSL … | sh` shows it instead of piping an empty body.
  The per-user `cxx-agent` background worker is installed by `cxx cron run`
  itself, not by a separate installer call, and only on a
  persistent host; elsewhere an existing unit is disabled, stopped and removed.
  Where it runs it remains present with messaging disabled and, on
  Claude-capable hosts, uploads changed native auth generations written by
  detached daemons; on other hosts those are uploaded at the next wrapper run.
  The `# cxx-managed-cron` maintenance line is installed only when the host's
  effective `wrapper.auto_update` is on, and then runs nightly. See
  [host runtime policy](host-runtime-policy.md).
- `GET /install/v2/{token}`, `POST /install/v2/{token}` — aliases of `GET /install/{token}` and `POST /install/{token}`; wrappers minted against the v2 URL keep working unchanged (the v2 launcher claims via the v2 URL).

## Admin (admin session cookie)

*New sessions* on each engine's tab of the Engines page (`/admin/engines#defaults`; the retired Quick Settings URL redirects there) uses `GET/POST /admin/model-defaults/{engine}` and saves every choice at once. Model and effort choices come from the returned catalog; selecting a model submits its `default_effort` together with the model, including `null` for models without effort control. Grok also offers the `context_windows`, preserving the chosen size across model and effort changes.

- Numeric JSON IDs and counts validated by typed integer schemas must fit the JavaScript safe integer range (−9007199254740991 to 9007199254740991). Decimal strings on endpoints with a string-based integer contract keep their existing format. Existing GUID text and timestamp inputs retain their historical grammar, including optional seconds and compact numeric offsets where offsets were accepted.
- Admin URLs that are both Svelte routes and JSON endpoints return the SPA shell when a browser explicitly prefers `text/html` with positive quality. Responses vary on `Accept`; generic wildcards and HTML with quality zero keep the JSON contract. API clients should send `Accept: application/json` to receive JSON from colliding paths such as `/admin/hosts`, `/admin/projects`, project detail slugs and their `notes` / `todos` / `files` / `feedback` tabs, and `/admin/users`.
- The static application's `/admin/_app/version.json` identifies its build inputs. If a retired lazy-loaded module fails during navigation, an older open tab uses this marker to reload the requested page from the new release. Publishing a release alone does not reload an idle tab.
- `GET /admin/overview` returns the host count, average refresh age, latest log timestamp, versions (including runner and quota flags), ChatGPT usage, quota controls (`quota_limit_percent`, `quota_week_partition`), `cdx_silent`, `admin_theme`, `reverse_dns_enabled`, `insecure_approval_enabled`, `inactivity_window_days` and optional Codex version pin metadata (`client_version_lock`, `client_version_lock_updated_at`). The GET reads the canonical Codex account’s stored `chatgpt_usage` and derives `chatgpt_usage_summary` (normal and Spark windows) from the same observation. Legacy unscoped credentials use unscoped history. Opening the Overview leaves quota collection to the provider worker. With no stored observation, both values and `chatgpt_next_eligible_at` are null and `chatgpt_cached` is false. An existing observation sets `chatgpt_cached` to true and keeps its original timestamps even after the next refresh becomes due. After a failed refresh, the last usable reading keeps its observation time, alongside the failed attempt’s error, attempt time and retry deadline. If the failure is the only observation, its error status is shown directly.
The dedicated WebSocket endpoints run their existing admission checks for both GET and HEAD. An admitted HTTP request without a protocol upgrade receives an empty 404. Only a WebSocket upgrade reaches the socket handler. This applies to the admin, companion, communicator and host daemon connections.

- `GET /admin/ws/info` returns `enabled`, `url`, `last_event_id`, `heartbeat_seconds` and `backlog_limit`. A current admin session can open the push-only `/admin/ws` endpoint. Its `hello` frame carries the owner stream epoch, sequence, timestamp and `resync: true`. Published events carry `type`, `payload`, `ts`, `epoch` and `sequence`. The owner rechecks the active user and session on state changes and before delivering events. An absolute deadline closes an expired session even when the stream is idle. Heartbeat `ping` frames check ownership and require no session database query.
- A committed `control_state.changed` event carries the changed owner tables and `authorization_mode_changed`. A change in authorization mode requires refreshing the session capabilities and invalidating protected data. Volatile presence updates emit no such event.

  - The event-type catalog is the exported list in `api/src/ws/events.ts`, kept in lock-step with the frontend's `lib/ws/events.ts` by `api/test/unit/ws/event-invalidation-coverage.test.ts`. Families: logs (`log.*`), hosts (`host.*`), users, projects (`project.*`), the project board (`board.*`, below; the 1.0 `project.card.*` events are retired), authoring (`agents.stored`, `skill.*`, `memory.*`, `shared_memory.*`, `claude_artifact.*`), provider keys, fleet secrets (`secret.*`), `settings.changed`, agent portal (`agent_portal.*`), agent messaging (`agent_messaging.*`), Git Director (`git_director.*`), file transfer (`transfers.changed` plus the operator actions `transfers.module_toggled` / `transfers.limits_changed` / `transfers.deleted`), usage, passkeys, the insecure window (`insecure.*`) and `toast`. Audit-only facts such as a secret reveal or a transfer download are recorded with `broadcast:false` and never appear on the socket.
  - Project board events (card #3, `api/src/services/board/events.ts`), published after a board write committed, never for a replay or a dry-run; the board's owned tables also reach the console through `control_state.changed`:
    - `board.card.changed` `{project, board_id, card_id, number, revision, change, changes}` — one per card the write touched; `change` is the first board event type of the write for that card (`card.moved`, `claim.acquired`, …), `changes` all of them in order.
    - `board.question.changed` `{project, question_id, recipient_ids}` — a question was asked, answered, followed up, closed or edited.
    - `board.inbox.changed` `{principal_ids}` — whose inbox a question change touched (recipients and the author).
    - `board.import.progress` `{run_id, trigger, dry_run, step, total, index, project, counts, error, summary, at}` — the live steps of a board import, for the boot import and for preview and import from board settings (`api/src/services/board/import-progress.ts`). One run shares one `run_id`; `trigger` is `boot` or `console`; `dry_run` is true for a preview, which writes nothing. `step` is `started` (`total` projects in the run), `project` (project `index` of `total` begins; `project` is `{id, slug}`), `imported` (its import committed, or the preview found nothing in conflict; `counts` is the import report's `{boards_created, columns_created, cards_created, cards_updated, cards_unchanged, conflicts, renumbered, deps_created, deps_removed, leases_created}`), `conflicts` (as `imported`, but cards changed on both boards were left alone), `failed` (`error` is `{code, message}`) or `done` (`summary` is `{imported, conflicts, failed}`). Fields a step does not use are null; `at` is the step's time. The console folds these into the import view instead of invalidating a query.
  - Admin clients route published event types into targeted query domains
    (logs, hosts, projects, knowledge, access, fleet settings, messaging, and
    portal state) instead of full-page reloads. Unknown event types do not
    trigger a speculative refresh.
- Settings mutations now emit explicit log actions for push fanout: `admin.api.state`, `admin.cdx_silent`, `admin.theme`, `admin.reverse_dns`, `admin.insecure_approval`, `admin.codex_version`, `admin.quota_mode`, and `admin.prune_policy`.
- `GET /admin/auth/status` — admin auth status (`has_users`, `admin_count`, `enforced`, `authenticated`, `user`, `capabilities`, `authorization_mode`, `passkeys_registered`, `passkey_login_available`, and `password_reset`). `capabilities` is the session's effective set under the fleet's current `authorization_mode` (`compatible` | `strict`) — the console's only source for which controls to show, and presentation only: the server re-checks every request against `api/src/security/route-capabilities.ts`.
- `POST /admin/auth/login/method` — username-first admin login probe. Body `{username}`; returns `{methods, password_reset}`: `methods` is `["password"]`, or `["passkey","password"]` once any passkey is registered; `password_reset` is `email` when `SMTP_HOST` is set and `unavailable` otherwise (the console then names another owner and `bin/install.sh reset-owner-password` instead of offering a reset link, which would go nowhere). The answer does not depend on the name. `GET /admin/auth/status` carries the same `password_reset`. No HTTP route resets a password without a reset token: the installer command runs offline in the API image.
- `POST /admin/auth/login` — login with `{username, password}`; issues an HTTP-only session cookie. Every refusal is 401 `invalid_credentials`, except that a user with passkeys gets 403 `passkey_required` after the correct password. Limits for all public `/admin/auth/*` POST routes: 429 `too_many_attempts` with `Retry-After`; failures are logged as `admin.login_failed` ([Security](SECURITY.md)).
- `POST /admin/auth/logout` — clears the session cookie.
- `POST /admin/auth/password/change` — authenticated self-service password change. Body `{current_password, new_password, confirm_password}`; rejects wrong current passwords and confirmation mismatches, applies the existing admin password policy to `new_password`, updates the current user’s password hash, expires outstanding reset tokens, and signs out other sessions for that same user while keeping the current session active. Paired companion devices (and open pairing codes) and connector grants of the user end in the same command.
- `POST /admin/auth/passkey/login/options` — begin passkey login. Body `{username}` returns WebAuthn `challenge`, `rpId`, `timeout`, `userVerification:"required"`, and `allowCredentials` with that user's passkeys. An unknown name or a user without a passkey gets invented, stable credentials; with a single active user every name means that user. Body `{}` is accepted only when exactly one active admin user exists and that user has passkeys, enabling `/admin/login` to open the passkey prompt directly. Fails when the single-user shortcut is ambiguous (422) or nobody has a passkey (409 `no_passkeys`).
- `POST /admin/auth/passkey/login` — completes passkey login. Validates RP ID, exact origin, `UP`, `UV`, signature, challenge single-use, and credential ownership before issuing the normal admin session cookie. A failed assertion is 401 `invalid_credentials`; an unknown or expired challenge 409 `challenge_invalid`. Sign-counter regressions log `admin.auth.passkey.sign_count_regression` and do not reduce the stored counter.
- `POST /admin/auth/passkey/register/options` — begin passkey registration for the authenticated admin session. Returns WebAuthn registration options with `residentKey:"discouraged"`, `userVerification:"required"`, and exclude-credentials built from that user’s existing passkeys.
- `POST /admin/auth/passkey/register` — completes passkey registration. Body is `{response: PublicKeyCredentialJSON, name?: string}`; raw `PublicKeyCredentialJSON` bodies from stale clients are normalized for compatibility. Validates RP ID, exact origin, challenge single-use, `UP`, `UV`, `AT`, and supported COSE algorithms before storing the public key and metadata.
- `GET /admin/login` — standalone Svelte admin login page served by the admin SPA shell. Not an API route: a request that prefers `application/json` gets `404 Route not found`.
- `GET /admin/password/reset?token=...` — standalone password-reset page linked from recovery email.
- `GET /admin/hosts/{id}` — the page of one host (HTML shell of the console; the host comes from the path).
- `GET /admin/skills/new` — retired console URL (HTML shell) without a page of its own; **New skill** in the Library creates a skill.
- `GET /admin/account/password` — retired console URL (HTML shell); it leads to `/admin/account#security`, where you change your password.
- `GET /admin/account/passkeys` — retired console URL (HTML shell); it leads to `/admin/account#security`, where you add, rename and remove your passkeys.
- `POST /admin/auth/password/request` — public recovery request. Body accepts `{username}` or `{email}`; the response is uniform and does not wait for the mail, to prevent account discovery. Matching active accounts receive a one-hour, single-use link to `/admin/password/reset`, with at most 3 open links per user.
- `POST /admin/auth/password/reset` — consumes `{token, new_password, confirm_password}`, enforces password policy, rotates the password hash, expires the user's sessions and other reset tokens, and removes that user's passkeys so password login is available after recovery. Paired companion devices (and open pairing codes) and connector grants of the user end in the same command.
- `GET /admin/passkeys` — list the authenticated admin user’s registered passkeys (`id`, `name`, `transports`, `created_at`, `last_used_at`). Used by the `/admin/account/passkeys` page.
- `POST /admin/passkeys/{id}/name` — rename one of the authenticated admin user’s passkeys. Body `{name}`.
- `DELETE /admin/passkeys/{id}` — delete one of the authenticated admin user’s passkeys.
- `GET /admin/users` — list admin users (id, name, username, email, access_level, active, last_login_at, timestamps).
- `GET /admin/users/roles` — what each role may do (`users.read`, so every role): `{roles:[{id,label,description,capabilities[]}], capabilities:[{id,area,label}], authorization_mode}`, in display order, generated from the role capability table (`api/src/security/role-docs.ts` adds the words; both records are exhaustive by type). Feeds the People page's role descriptions and "What each role may do" matrix. The matrix is the Strict-mode table; `authorization_mode` says which mode the fleet is in.
- `POST /admin/users` — create user `{name, username, email, access_level, password, active?}`. Reachable without a session only while the user table is empty (`capability-after-bootstrap`), and the first user must be `owner` or `admin`; `POST /admin/setup/owner` is the preferred empty-install claim.
- `POST /admin/users/{id}` — update user fields (name/username/email/access_level/active/password). A new `password` signs the user out everywhere and expires their reset tokens. Paired companion devices (and open pairing codes) and connector grants of the user end in the same command.
- `DELETE /admin/users/{id}` — delete user (blocked if it would remove the last active admin).
- `POST /admin/users/wipe` — delete every account except the caller's, other owners included, with their sessions, passkeys and password resets. Owner only: the route's capability is `users.manage`, and the user service answers `403 owner_required` to anyone else (an admin). The body must carry `confirm:"WIPE"`. Returns `{removed}`. The caller stays, so the installation does not return to userless mode.
- Owner rule for create, update and delete: changing or deleting an account whose current role is `owner` (any field) and granting `owner` need an active owner as caller; the user service answers `403 owner_required` ("Only an owner can change an owner" / "Only an owner can grant the owner role") to anyone else. On an install with no active owner, an active admin may grant `owner`. The check runs inside the committing command against the caller's row as it is then. The last-admin guard (`409 last_admin`) still applies to owners, and the last active owner cannot step down, be deactivated or be deleted while other admins remain (`409 last_owner`). `POST /admin/users/:id` without an `active` field leaves the account's active state unchanged. Chatty's `user_update` and `user_delete` act as the signed-in admin and follow the same rule.
- `POST /admin/toasts` — emit an admin toast via websockets. Body: `{ message: string, title?: string, level?: "info"|"success"|"warn"|"error", timeout_ms?: number }` (aliases `body`/`text`, `tone`). Returns the created admin event.
- `GET /admin/hosts` — list hosts with canonical digest, digests history, versions, API calls, IPs (`ip4` and `ip6` when a dual-stack host binds both families), roaming flag, security flag (`secure`), VIP flag (`vip`), configured `engines` plus the parsed `engines_list`, insecure window fields (`insecure_enabled_until`, `insecure_grace_until`, `insecure_window_minutes`), `curl_insecure` (true = bake wrapper with TLS verification bypass for host sync), `browser_access` (agents on this host may use the built-in browser), per-host overrides (`client_version_override`, `claude_client_version_override`, `agents_document_id_override`, `lane_preference`, `model_override`, `reasoning_effort_override`, `claude_model_override`, `reverse_dns_mode`, `auto_update_override`), `auth_outdated` (true when host digest differs from the current canonical auth), `auth_source` (true when the host last submitted the current canonical auth.json), recorded users (username/hostname/first/last seen), and derived auto-update telemetry: `effective_auto_update_enabled`, `auto_update_state`, `auto_update_label`, `auto_update_emoji`, `auto_update_rank`, `auto_update_last_event_at`, and `auto_update_target_version`, plus `installer_used_at` / `installer_expires_at` from each host's latest install token (`null` when it has none; read in one query for the whole list).
  Each row also carries `engine_readiness`, keyed by `codex`, `claude`, `grok` and `kimi`. Entries contain `state` (`ready|attention|inactive`), `reasons` (`auth_missing`, `cli_unknown`, `cli_outdated`, `wrapper_unknown`, `wrapper_outdated`, `not_assigned`, `fleet_disabled`), `cli_version`, `cli_target`, `wrapper_version` and `wrapper_target` (versions/targets are nullable strings). Readiness uses the reported installed versions, host pins over fleet locks/targets, and the existing shared-wrapper fallback. Exact CLI targets require matching semver precedence; other CLI and wrapper targets accept equal or newer versions. Unknown/unparseable versions warn. Secure hosts require an engine-local recorded auth digest; its age or difference from canonical auth does not prevent readiness. Insecure hosts skip auth checks. Unassigned or fleet-disabled engines are inactive. This endpoint reads cached target metadata only, without provider probes or queries per host.

- `GET /admin/hosts/insecure` — list insecure hosts only (no secure hosts). Returns `count`, `active` (how many have `insecure_enabled_until` in the future), `hosts` with `id`, `fqdn`, `active`, `secure`, and `insecure_enabled_until` (RFC3339, timezone-aware), plus `domains` (`id`, `domain`, `active`, `enabled_until`, `window_minutes`), `domains_active`, and `fleet_window`. `domains` includes only unrevoked rules in force: `enabled_until` in the future, or `null` for a permanent rule, which has no end. A host is listed only while its window is open; the grace time after it grants nothing. Intended for quick UI actions (e.g. enable/disable buttons).
- `POST /admin/hosts/insecure/extend` — bulk-extend all currently active insecure windows by each host’s configured duration. Each active window is reset to `now + insecure_window_minutes` with its grace period recalculated.
- `POST /admin/hosts/insecure/disable-all` — bulk-close all active insecure windows, expire active domain auto-allows, and retract the fleet window.
- `POST /admin/hosts/insecure/window` — open the fleet-wide insecure window for `duration_minutes` (5–1440, default 480). Auto-allows every insecure host until the deadline and resolves the pending approval queue. Returns `fleet_window` with `until`, `window_minutes`, `hosts_opened` and `approvals_resolved`.
- `POST /admin/hosts/insecure/window/close` — close the fleet window and everything standing behind it. Returns `fleet_window` with `hosts_disabled` and `domains_expired`.
- `POST /admin/hosts/register` — owner/admin role required. Mint a host + single-use installer token for a given FQDN; calling it again for the same FQDN rotates that host’s API key, deletes prior pending installers, generation-fences any Agent Messaging runtime for the former credential, and issues a fresh one. With body `create_only: true` (what the console's Add host and setup send) a name that is already registered — compared ignoring case, surrounding spaces and a trailing dot — is refused with `409 host_fqdn_conflict` carrying `host_id` and `fqdn` (absent for a server-internal host), and nothing changes. The name of a server-internal host (the advisor, external clients) is refused the same way without `create_only` too, never rotated: those hosts are repaired at boot. Optional body `secure` (default `true`) marks the host as secure vs. insecure (ephemeral auth); optional body `vip` (default `false`) flags the host as VIP immediately (always warn on quota). Optional body `temporary` (boolean): when `true`, enables sliding expiry (2 hours since last successful host contact) by setting `expires_at`; each authenticated host request refreshes it. When `false`, clears any previous `expires_at`. Optional body `curl_insecure` (boolean): when `true`, bakes the host's signed wrapper config with `allow_insecure: true` (TLS verification bypass for sync), returns an installer command using `curl -k`, and makes the installer reuse `curl -k` for its own downloads. Optional body `daemon_enabled` (strict boolean) stores persistent-daemon enablement before returning the installer. New hosts use the canonical daemon defaults; re-registration changes only enablement, preserving the configured service user and limits. Omission preserves existing daemon configuration (new hosts remain disabled). **Add host** and the setup wizard leave this option off. Installation uses the existing Linux/systemd wrapper-sync path and requires root and eligible Agent Messaging; enablement alone is not readiness. A configuration/audit failure returns an error rather than installer success; host registration may already have occurred. Optional body `reverse_dns_mode` (`global` | `enabled` | `disabled`) sets the per-host override for reverse DNS enforcement. Optional body `engines` selects `codex`, `claude`, or both for the host and drives installer minting mode. Optional body `duration_minutes` (integer 0–480) applies when `secure=false` and sets the initial insecure window duration (and persisted `insecure_window_minutes`) for the new/rotated host; when omitted, insecure registration keeps the default 30-minute provisioning window and stored 10-minute extension duration. Installer tokens capture the public base URL (trusted Host/proto or `PUBLIC_BASE_URL`) and return installer metadata with `mode` (`codex`, `claude`, `both`) plus a human label; creation fails if no valid base is available.
- `POST /admin/hosts/quick-register` — mint an insecure temporary throwaway host without a supplied FQDN. Body requires `engines` (any nonempty combination of `codex`, `claude`, `grok`, and `kimi`) and accepts optional `duration_minutes` (integer 0–480). The server generates a short `tmp-YYYYMMDD-HHMMSS-xxxxxx` name, sets `secure=false`, `vip=false`, `curl_insecure=false`, and `expires_at` to 2 hours ahead, then returns the same host + installer metadata shape as `/admin/hosts/register`.
- `GET /admin/hosts/{id}/detail` — one host in detail: the host row plus per-engine version summaries, available client versions, canonical auth metadata, and the global `auto_update_enabled` / `reverse_dns_enabled` / `inactivity_window_days` context. The host object carries `installer_used_at` / `installer_expires_at` from its latest install token (both `null` when none), `claude_reasoning_effort_override`, `insecure_window_minutes` (the host's stored sliding-window length, `null` until one was set), `auto_update_override` (`true`/`false`, or `null` when the host follows the fleet setting; `effective_auto_update_enabled` is the resolved value), `launch_picker_override` and `effective_launch_picker_enabled` (the same pair for the launch picker; the context carries the fleet's `launch_picker_enabled`, and the list rows carry the override), `engine_readiness` computed exactly as for `GET /admin/hosts` (same cached targets, no provider probes), `cxx_update` (the host's latest cxx self-update attempt from `POST /host/cxx-update/report`: `attempt_id`, `target_version`, `from_version`, `status` = `started|downloaded|verified|swapped|running|failed`, `reached` = the receipt time of each phase or `null`, `failed_after`, `reason`, `started_at`, `updated_at`, `stalled` = an unfinished attempt silent for 30 minutes; `null` for a host whose cxx never reported one, and the console then draws no steps; the list rows carry it too), `temporary` (the host has an expiry and is removed 2 hours after its last contact), and `removal_at` / `removal_reason` (`temporary`, `inactive` or `not_installed`): when the pruner removes the host if nothing changes, from the pruner's own deadlines and inputs (`services/host-pruning.ts`), both `null` when no rule applies (inactivity pruning off, a connected host that is not temporary, the reconnect grace after a restart). `claude_usage_silence` lists the Claude accounts this host's live sessions have used for 2 hours while the host sent no usage report since they started and no reading of the account arrived (`account_id`, `account_label`, `since`: the earliest session start, `last_reading_at`: the account's newest reading or `null`; unlimited accounts left out; `services/claude-usage-silence.ts`, the accounts row's `usageSilent` rule, 2026-12-15); the page says "This host reports no usage for <accounts>; readings may be behind" in its muted engine notes. It reads only what is on record and never asks the provider. Unknown ids return `404 host_not_found`. This is the JSON payload behind the `/admin/hosts/{id}` page.
- `POST /admin/hosts/{id}/installer` — re-mint a single-use installer token for an existing host without rotating its API key. Optional body `engines` targets any combination of the four engines, and optional body `curl_insecure` atomically updates the host's curl-insecure flag before minting so the returned command reflects the setting shown on the host's page. When omitted, the installer uses the host's stored engine set and current `curl_insecure` flag. The endpoint deletes prior pending installer tokens for that host and returns `{host, installer}` with the same installer metadata shape as registration. Hosts whose encrypted API key is unavailable return `409 host_api_key_unavailable`; `POST /admin/hosts/{id}/rotate-key` is the way out.
- `POST /admin/hosts/{id}/rotate-key` — `hosts.security_transition` (owner/admin, both authorization modes). "Renew key…" on the host page. Body `{fqdn}` must equal the host's FQDN exactly (`422 host_fqdn_mismatch` otherwise). Gives the host a new API key and a single-use installer and changes nothing else: trust, VIP, TLS, expiry, engines, reverse-DNS mode and remote sessions stay. Like re-registering, it deletes prior pending installers, suspends Agent Messaging for the old credential (`host_auth_rotated`) and revokes the host's MCP sessions; an untrusted host gets the 30-minute provisioning window. The old key is never read, so it also recovers a host whose stored key cannot be decrypted. Audited as `host.key_rotated`. Returns `{host, installer}` like registration; `404` for an unknown or server-internal host.
- `POST /admin/hosts/{id}/engines` — replace the host engine switch set. Body: `{engines:["codex"|"claude"|"grok"|"kimi", ...]}`; at least one engine is required. The stored value is canonicalized as a comma-separated list in `codex,claude,grok,kimi` order (for example `codex`, `claude,grok`, or `codex,claude,grok,kimi`). Disabled engines are rejected on host-facing engine-scoped routes with `403 engine_disabled`; the next successful `cdx`/`clx`/`cgx`/`ckx` run reconciles the peer wrappers locally.
- `POST /admin/hosts/{id}/secure` — toggle the host’s security mode (`secure:
  true` keeps native auth locally; `false` makes the last exiting auth-aware
  cdx/clx process purge credentials while retaining explicit logout intent).
- `GET /admin/wrapper/rollout` — staged cxx rollout status (`hosts.read`): `enabled` (the effective switch), `enabled_source` (`setting` when an operator chose, `env` for the `CXX_WRAPPER_ROLLOUT_ENABLED` default), configured `settings` (`stages`, `soak_minutes`), the current `rollout` (state plus `stage`, `next_stage`, `soak_ends_at`, `confirmed_host_ids`) or `null`, and every host's `canary` / `excluded` / `running` / `admitted`.
- `GET /admin/wrapper/rollout/enabled` — `{enabled, source}` of the rollout switch (`hosts.read`).
- `POST /admin/wrapper/rollout/enabled` — `{enabled: boolean}` (`hosts.manage`); persists an operator choice in the `versions` row `wrapper_rollout_enabled`, which overrides the `CXX_WRAPPER_ROLLOUT_ENABLED` environment default. Read per request: a toggle applies to `/cron/check` and the signed config at once, no restart. Audit action `admin.wrapper_rollout_enabled`. Turning it off ignores any stored rollout; turning it on affects the next published cxx release.
- `POST /admin/wrapper/rollout/:action` — `halt` (optional `reason`), `resume` (restarts the current stage's soak), `promote` (next stage now) or `complete` (release to every host now); `hosts.manage`. Returns the status body; `409` when no rollout is active or halted. Halting never reverts an updated host.
- `POST /admin/hosts/:id/wrapper-canary` — `{enabled: boolean}`; marks a host as a rollout canary (`hosts.manage`). A canary added during a rollout is admitted immediately.
- `POST /admin/hosts/{id}/temporary` — keep a temporary host: body `{temporary: false}` clears its expiry, so only the inactivity and never-installed rules still apply (`hosts.manage`). `temporary: true` is refused with 422 (a host becomes temporary only at registration). A host that is not temporary answers 200 unchanged; one already past its expiry answers 409 `host_expired`. Writes `admin.host.temporary` and the `host.updated` admin event.
- `POST /admin/hosts/{id}/vip` — toggle VIP status (`vip: true` means quota kill switch is never enforced for this host; warn-only even when the global policy is deny). VIP also makes the host a valid System Spawn source while the fleet switch `host_spawn_enabled` is on, so turning it on needs `hosts.security_transition` (owner/admin) in both authorization modes; without it the answer is 403 `admin_role_required` with `required_capability: "hosts.security_transition"`. Turning it off needs `hosts.manage`.
- `POST /admin/hosts/{id}/launch-picker` — set the per-host launch-picker override (`hosts.manage`). Body: `{override: true|false|null}`, required; `null` follows the fleet `/admin/launch-picker` setting. Returns `{host}`; 422 without `override`.
- `POST /admin/hosts/{id}/auto-update` — set the per-host auto-update override. Body: `{override: true|false|null}`; `null` follows the fleet `/admin/auto-update` setting.
- `POST /admin/hosts/{id}/browser` — whether agents on this host may use the built-in browser (`hosts.manage`). Body: `{ "browser_access": true|false }`, default true. Read on every tool call, so it applies at once; the `browser_*` tools and their guidance disappear for the host.
- `POST /admin/hosts/{id}/insecure/enable` — for insecure hosts only; opens a sliding window where `/auth` calls are permitted. Optional JSON body `duration_minutes` sets the window length (integer 0–480, defaults to the last stored value or 10). Each `/auth` call extends the window by the configured duration.
- `POST /admin/hosts/{id}/insecure/disable` — closes the window immediately and clears any grace; retrieve-style insecure-window-gated calls are denied until re-enabled, while `/auth` `store` remains eligible under normal auth/IP/reverse-DNS/installation/runner validation rules.
- `GET /admin/insecure-approval` — returns `{ enabled: bool }` for the insecure-host approval gate. Stored only: nothing on the server reads it, so the console offers no switch for it.
- `POST /admin/insecure-approval` — enable/disable insecure-host approval gate (`enabled` boolean).
- `GET /admin/insecure-approvals/pending` — list unresolved insecure approval requests for the admin queue. Returns `requests[]` with `id`, `host_id`, `fqdn`, `request_ip` (the caller's address, refreshed on each poll), `requested_at`, `updated_at` (the heartbeat: stamped every time the waiting host re-polls), `status`, `expires_at` (`requested_at` + 5 minutes, when the server auto-denies it), and `live` (`true` once the host polled again after asking — someone is parked on the approval box; one-shot headless calls stay `false`). Top-level `needs_operator` counts the requests that wait on the operator: `status` pending, `live` true and `expires_at` in the future (`api/src/services/access-request-rule.ts`). Every count of hosts asking for access uses this rule: the Overview's Needs you, the **Access requests** row of the sidebar and phone menu, the Hosts filter, the host's page, the access box, Chatty's starters and the Android app's `liveApproval`. The other rows stay listed in the **Host access** sheet. Stale requests are retired before listing and every 10 seconds by the insecure worker, each publishing `insecure.denied` with a `reason`: `timeout` (five minutes unanswered; status `denied`, starts the 60-second deny cooldown), `abandoned` (no poll for 30 seconds; status `expired`, no cooldown), or `superseded` (host deleted, made secure, or already inside an open window; status `expired`). A polling host whose pending request was abandoned gets a fresh request instead of a cooldown, and the first re-poll of a new request publishes `insecure.requested` with `live: true`.
- Unattended traffic never opens an approval: `POST /auth/sessions/heartbeat` (a running session's lease timer) and any gated `/auth`, `/auth/sessions`, `/sync/status` or `/sync/bootstrap` request carrying `X-Cxx-Unattended: 1` (a communicator's scheduled resync; the header is forwarded over the communicator connection) are admitted while the host's window, a matching domain allow or the fleet window is open — sliding the window like any other call — and otherwise get `423 insecure_pending` with no request inserted and no waiter interest recorded. Before, a background resync stuck on an error retried every minute and raised a new live approval popup and companion push each time.
- The console opens a box for every new live, unexpired, unresolved pending request ID, on every page except the Overview, which lists it under Needs you. It rereads the queue on the live event, on load and after a reconnect; it does not poll. Requests with `live: false` stay listed in the **Host access** sheet but open nothing; resolved rows in cached reads are excluded as well. The box closes once its last request is settled; the sheet stays open.
- `POST /admin/insecure-approvals/{id}/allow-domain` — approve a pending insecure-host request and add or update a domain auto-allow rule (auto-opens matching subdomains while the rule is active). Body: optional `domain` (defaults to the host's parent domain and must be a proper suffix of the host FQDN, else `422`), optional `duration_minutes` (`0..480`, default 480 — the host's stored window is not consulted), optional `permanent` (stores `enabled_until: null`, a rule that never lapses; `window_minutes` still sets how long each matched host's own window stays open, and `disable-all` still clears it). Pending requests older than five minutes are auto-denied before approval. Because the gate admits every host under the domain from that moment, every other pending request the rule covers is approved and its window opened in the same call, using the same suffix rule the gate uses; the response returns `cleared_request_ids` alongside `request`, `host`, and `domain`.
- `POST /admin/insecure-approvals/{id}/approve` — approve a pending insecure-host request and open the host window. Pending requests older than five minutes are auto-denied before approval. Optional body `duration_minutes` (`0..480`); when omitted the grant is 480 minutes rather than the host's stored sliding window, and whichever length is granted is written back as the host's `insecure_window_minutes` so the next request does not collapse it to ten.
- `POST /admin/insecure-approvals/{id}/deny` — deny a pending insecure-host request (client remains blocked).
- `POST /admin/insecure-domain-allows/{id}/revoke` — revoke a domain auto-allow rule (future subdomain connections will require approval again).
- `POST /admin/hosts/{id}/roaming` — toggle `allow_roaming_ips`.
- `POST /admin/hosts/{id}/release-ip-binding` — clear the stored `ip4` and `ip6` bindings for a controlled network move while retaining the host's secure and roaming settings. The next valid host-authenticated request establishes the replacement binding. The release records the prior addresses in the admin audit trail. On a secure, non-roaming host the first request after release binds only its own family; the other family is then refused until roaming (or an insecure window) lets it bind. A host-key request refused by the binding gets `401 ip_mismatch` with `ip_family` (`ipv4`|`ipv6`) naming the refused request's own family and `seen_ip`, the source address the server saw (a host behind NAT or on a floating cluster address cannot see it itself); the body never names the bound addresses. The server log records each refusal with host id, FQDN, seen address and both bound addresses (`host request refused: source address does not match the bound IP`). A host whose source address changes by design — a Pacemaker/keepalived VIP that becomes the source address of whichever node holds it, or a NAT pool — needs roaming (`POST /admin/hosts/{id}/roaming`), not repeated releases.
- `POST /admin/hosts/{id}/reverse-dns` — set per-host reverse DNS enforcement (`mode`: `global` | `enabled` | `disabled`).
- `POST /admin/hosts/{id}/curl-insecure` — toggle TLS verification bypass for host sync (`allow` boolean). Future signed wrapper configs carry `allow_insecure: true`.
- `POST /admin/hosts/{id}/model` — set per-host model overrides. `claude_reasoning_effort_override` accepts `null` only: no route sets Claude's effort, but a value stored earlier stays in force and can be cleared this way.
  - Body: `{model_override: string|null, reasoning_effort_override: string|null, claude_model_override: string|null, grok_model_override?: string|null, grok_reasoning_effort_override?: string|null}`.
  - Null/empty values mean “Standard (global)”; Codex changes apply to the baked per-host `cdx` wrapper, Claude changes to the baked per-host `clx` wrapper, and Grok changes to the baked per-host `cgx` wrapper.
  - `model_override` is strict-allowlisted to `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`.
  - GPT-6.1 Sol (default effort `low`), Astra, both older Sols and Terra accept `low|medium|high|xhigh|max|ultra`; both Lunas stop at `max`.
  - GPT-5.5 is not offered; stored selections migrate to `gpt-6.1-sol`, preserving a valid effort (otherwise `low`). The fleet default is `gpt-6-astra` with `low` reasoning.
  - Stored retired Codex IDs preserve compatible effort or use the successor's native default.
  - Current documented replacements are `gpt-5.4` → `gpt-6-sol` and `gpt-5.4-mini` → `gpt-6-luna`; older known IDs without a named successor retain the Astra fallback.
  - Already migrated Astra selections and unknown custom-provider IDs are not reinterpreted.
- `POST /admin/hosts/{id}/codex-version` — set per-host Codex CLI version override. Body: `{selection: "global"|"<x.y.z>"}` (or `client_version_override` as a string/null). `global` clears the override and uses the fleet policy; explicit versions below the internal minimum `0.125.0` are coerced upward to `0.125.0`. A host override is served to that host as `client_version_override` with `client_version_enforce_exact=true`, so the wrapper matches it exactly rather than treating it as a floor. `fleet` and `default` are accepted as synonyms of `global`. The console has no editor for this pin (D-6); it lists a stored pin under Per-host exceptions and clears it with `selection: null`.
- `POST /admin/hosts/{id}/claude-version` — set per-host Claude Code CLI version override. Body: `{selection: "global"|"<x.y.z>"}` (or `claude_client_version_override` as a string/null). `global` clears the override and uses the fleet Claude policy. Explicit versions must be semantic (`x.y.z`); responses include the normalized override and effective version. As with the Codex equivalent, a host override is served to that host as `client_version_override` with `client_version_enforce_exact=true`. `fleet` and `default` are accepted as synonyms of `global`.
- `GET /admin/hosts/{id}/agents-extra` — read the host's optional extra agent instructions (`hosts.read`). Returns `{host_id, fqdn, content, size_bytes, sha256, max_bytes}`; `content` and `sha256` are `null` and `size_bytes` is `0` when none are set. `max_bytes` is the server cap (32768 UTF-8 bytes). The text is deliberately not part of `GET /admin/hosts` or the host detail payload.
- `PUT /admin/hosts/{id}/agents-extra` — set or clear them (`hosts.manage`). Body: `{content: string|null}` (strict). The text is trimmed and CRLF is normalized to LF; blank or `null` clears it (`hosts.agents_extra = NULL`). More than 32768 bytes after trimming, NUL bytes or a non-string answer `422 validation_failed` (`param: content`). Same response shape as GET. Writes an `admin.host.agents_extra` audit entry carrying only `agents_extra_bytes` + `agents_extra_sha256` (or `cleared: true`), never the text, and publishes `host.updated`. Every engine's served document for this host changes on its next bundled sync (see the `agents` block of `POST /sync/bootstrap`).
- `POST /admin/hosts/{id}/agents-version` — set per-host AGENTS.md version override. Body: `{selection: "global"|<version_id>}` (or `agents_document_id_override` as a numeric/null). `global` clears the override and uses the fleet setting; selecting a version pins this host to a specific AGENTS.md revision. `fleet` and `default` are accepted as synonyms of `global`.
- `DELETE /admin/hosts/{id}` — delete host + digests.
- `POST /admin/auth/upload` — validate/store canonical `auth.json` (system or host-scoped). A configured, reachable runner and positive live verdict are mandatory.
- `POST /admin/auth/seed-command` — mint a one-time seed command (`curl -fsSL ... | bash`) that uploads local canonical credentials to the server. Body accepts `{engine: "codex"|"claude"|"grok"|"kimi"}` and defaults to `codex`; Codex scripts read `~/.codex/auth.json`, while Claude scripts read `~/.claude/.credentials.json` including current Claude Code OAuth credentials. Grok scripts never read a live `~/.grok/auth.json`: they run a dedicated `grok login --device-auth` in a throwaway `GROK_HOME` and erase it after upload, because xAI rotates refresh tokens and a login must have exactly one refresher; `GROK_SEED_AUTH_PATH` explicitly opts into uploading an existing file nothing else will use. The dedicated login runs with `GROK_LOGIN_DPOP=0` and `GROK_LOGIN_DPOP_UPGRADE=0`, and every Grok canonical write refuses a key-bound (DPoP) login with `422` ([interface-cgx.md](interface-cgx.md) → *Key-bound (DPoP) sign-in stays off*). The script normalizes plain credential files by adding `last_refresh` when missing and prints server validation errors on upload failure. Returns `command`, `engine`, and `expires_at`. Tokens expire after `AUTH_SEED_TOKEN_TTL_SECONDS` (default 900s). The server atomically reserves a token for one store attempt and releases it after ordinary validation/runner/store failure so the same recovery token can retry. An unsafe runner refresh/readback failure keeps the token consumed because the submitted refresh token may already be spent or its replacement may already be stored pending.
- `GET /seed/auth/{uuid}` — returns an engine-specific shell script that checks the token’s credential path (`~/.codex/auth.json` for Codex, `~/.claude/.credentials.json` for Claude; Grok runs the dedicated device login described above) and posts it to `/seed/auth/{uuid}`. Intended for `curl -fsSL ... | bash`. A missing, used or expired token answers HTTP 200 with `X-Installer-Error` (`seed_not_found`, `seed_used`, `seed_expired`, ...) and a script that prints the reason to stderr and exits 1.
- `POST /seed/auth/{uuid}` — accepts a raw credential payload (or `{ "auth": ... }`), validates it for the token’s engine, stores canonical auth, and consumes the seed token after a successful store. A configured, reachable runner and positive live verdict are mandatory.
- `GET /seed/v2/auth/{uuid}` / `POST /seed/v2/auth/{uuid}` — aliases of the `/seed/auth/{uuid}` pair above; seed commands minted against the v2 URL keep working unchanged.
- `GET /admin/api/state` / `POST /admin/api/state` — read/set persisted `api_disabled` flag (when true, all API routes return 503; `/admin/api/state` stays reachable so operators can re-enable). The flag is admitted globally before authentication and handler work; only the actual `/admin/api/state` route (including its supported trailing slash) and the health probes `GET /healthz` and `GET /readyz` are exempt, and SPA lookalikes remain disabled. The probes carry no fleet data; blocking them would mark the container unhealthy and make `compose up --wait` (deploys, `bin/orchestrator start`) fail while traffic is only paused. Console sign-in and `GET /admin/auth/status` are blocked too, so an operator without a live session cannot reach this route; the recovery is `bin/install.sh api-traffic on|off|status` on the server (no HTTP route). `status` reads the row while the API runs; `on`/`off` stop the API around the write, because the running API answers the flag from its in-memory owner state, and record the same `admin.api.state` log row as this route with `{"disabled":…,"via":"installer"}`.
- `GET /admin/api/surfaces` / `POST /admin/api/surfaces/{surface}` — list exposed APIs with their backend engine, kill switch and active key count; switch a surface's backend and/or kill switch. See [Exposed API routing](#exposed-api-routing-any-to-any).
- `GET /admin/engines/state` / `POST /admin/engines/{engine}/state` — fleet-wide engine master switches: list each engine's on/off state, or switch one with `{enabled}`. See [Engine master switches](#engine-master-switches).
- `POST /host/cxx-update/report` — a host's cxx reports the phase of the self-update it is running (host API key, same auth as `/host/engine-destroy/report`). Body `{attempt_id: uuid, target_version, phase: "started"|"downloaded"|"verified"|"swapped"|"failed", reason?}` (strict; `reason` only for `failed`, one line, 300 characters). `started` = the update began, `downloaded` = the release is on disk (or the prefetched copy was taken), `verified` = digest matched and the staged binary passed its self-check, `swapped` = the installed binary was replaced, `failed` = the attempt ended without a swap. The server keeps the latest attempt per host in the `versions` key `cxx_update_host_<id>` (no migration): each phase with the time it was received, the target version, the version the host reported before, and for a failure the last phase reached and the reason. A new `attempt_id` replaces the record; a repeated phase, or any phase after `swapped` or `failed`, changes nothing (`recorded:false`). Every change publishes `host.cxx_update` (`{id, status}`); the console invalidates its host queries on it. The last step, the new version running, is never reported: it is true once the host's reported cxx version reaches `target_version`. cxx sends the reports best-effort (5 s each, the first failed report switches the rest of the attempt off, an answer other than 200 such as a server without the route changes nothing about the update); builds that predate them send nothing, and such a host has `cxx_update: null`.
- `GET /admin/engines/{engine}/destroy`, `POST /admin/engines/{engine}/destroy`, `DELETE /admin/engines/{engine}/destroy`, `POST /admin/engines/{engine}/destroy/purge`, `POST /host/engine-destroy/report` — fleet-wide destroy engine. See [Engine destroy](#engine-destroy).
- `GET /admin/openai/keys` — list all OpenAI API keys (engine-filtered). Returns `{status, data: [{id, name, key_prefix, is_active, use_count, last_used_at, expires_at, engine, created_at, updated_at}]}`.
- `POST /admin/openai/keys` — create a new OpenAI API key. Body: `{name: string, expires_at?: string, backend_engine?: "codex"|"claude"|"grok"|"kimi"}`. Returns the full key (shown once) and the record. Keys use the `sk-cdx-` prefix.
- `PATCH /admin/openai/keys/{id}` — edit a key's name and routing. Body: `{name?, backend_engine?, source?, fallback?}`; see [Exposed API routing](#exposed-api-routing-any-to-any).
- `POST /admin/openai/keys/{id}/toggle` — enable or disable an OpenAI API key. Body: `{active: bool}`.
- `DELETE /admin/openai/keys/{id}` — delete an OpenAI API key.
- `GET /admin/model-defaults/{engine}` — read the fleet CLI model defaults for `codex`, `claude`, `grok`, or `kimi`.
  - Returns `{status:"ok", engine, model, reasoning_effort, catalog:[{model, persistent_efforts, default_effort, min_cli_version?, live_catalog_required?}]}`; the catalog is the authoritative model-dependent selector contract (derived from the fleet model registry, `docs/model-registry.md`; `live_catalog_required: true` marks an unverified id such as `gpt-6.1-luna` that launchpads offer only where the host's native catalog lists it), and `min_cli_version` (Codex Terra; Claude Fable 5.1, Opus 5.5/5.6, Sonnet 5.5/5.6, Haiku 5.5, Mythos) is the documented native CLI floor.
  - Claude also returns `entitlements` (`["mythos"]` while an enabled Claude account is CVP-verified, else `[]`); catalog entries of an account-gated model carry `entitlement: "mythos"` and appear only while it is open. When the stored model (or a host override) is a Mythos model and the gate is closed, `gated_fallback: {stored, rendered}` names what hosts get instead (`claude-fable-5-2`); the stored value is kept. `POST` refuses a Mythos model with 422 while the gate is closed, as `POST /admin/hosts/{id}/model` does for a Claude host override, except the stored model itself (re-saving it with another effort keeps it; the console sends `gated_fallback.stored` for an unchanged selection).
  - GET is read-only: if no engine config row exists it reports the effective catalog default (Codex Astra/low, Claude Sonnet 5/high, or Grok `grok-4.7`/high) without creating a row.
  - Codex model defaults are GPT-6 Sol/GPT-6 Luna/GPT-5.6 Terra/GPT-5.6 Luna `medium` and Astra/GPT-6.1 Sol/GPT-6.1 Terra/GPT-5.6 Sol `low` (the retired Spark model is not in the catalog); its accepted effort sets match the per-host contract above.
  - Grok's catalog is `grok-4.7`, `grok-4.7-build-fast`, and `grok-4.6` (`low`/`medium`/`high`/`xhigh`) plus `grok-4.5` (`low`/`medium`/`high`), all defaulting to `high`.
- For Grok only, the model-defaults response also includes `context_window` and each catalog entry adds `context_windows: [256000, 500000]` and `default_context_window: 256000`. POST additionally accepts `context_window?: number|null`: omission preserves the saved window (256000 on a new config), `null` resets to the catalog default, and other values return HTTP 422. The canonical structured setting renders as `[model."<effective-model>"].context_window` in native Grok TOML, including when a host overrides the model. Model/effort-only callers remain compatible; Codex and Claude reject this field. The selected window is included in the `admin.model_defaults` audit event.
- `POST /admin/model-defaults/{engine}` — set the fleet CLI defaults. Strict body: `{model: string, reasoning_effort?: string|null}`. Omitted/null effort selects the model's `default_effort`; unsupported engines, models, efforts, or extra fields return HTTP 422 `validation_failed`. Codex persists `model` / `model_reasoning_effort`; Claude stores the abstract fleet `model` / `effortLevel` and renders native `modelSettings[canonicalModel].effortLevel`; older models also receive the compatible top-level key. Claude persistent capabilities are Fable 5/5.1, Opus 5, Opus 4.8, and Sonnet 5 `low|medium|high|xhigh` (default `high`); Opus/Sonnet 5.6 and Opus/Sonnet/Haiku 5.5 have the same set with default `medium`; Opus 4.7 defaults to `xhigh`; Opus/Sonnet 4.6 support `low|medium|high` (default `high`); Opus 4.5 and Haiku 4.5 have no native effort value (`null`, so managed effort keys are removed). This follows the native CLI settings schemas: Codex effort is model-dependent, while Claude Code persists only `low|medium|high|xhigh`; its `max` effort is session-only and is intentionally not offered here.
- `GET /admin/claude/keys` — list all Claude API keys (engine-filtered). Returns `{status, data: [{id, name, key_prefix, is_active, use_count, last_used_at, expires_at, engine, created_at, updated_at}]}`.
- `POST /admin/claude/keys` — create a new Claude API key. Body: `{name: string, expires_at?: string, backend_engine?: "codex"|"claude"|"grok"|"kimi"}`. Returns the full key (shown once) and the record. Keys use the `sk-ant-` prefix.
- `PATCH /admin/claude/keys/{id}` — edit a key's name and routing. Body: `{name?, backend_engine?, source?, fallback?}`; see [Exposed API routing](#exposed-api-routing-any-to-any).
- `POST /admin/claude/keys/{id}/toggle` — enable or disable a Claude API key. Body: `{active: bool}`.
- `DELETE /admin/claude/keys/{id}` — delete a Claude API key.
- `GET /admin/communicator/api-version` — requires `settings.read`. Communicator API level state: `{api_version, min_api, default_min_api, override_min_api, override_updated_at, clients}`. `api_version` is the level this server speaks, `min_api` the effective minimum (`max(code default, override)`, never above `api_version`), `override_min_api` the stored `versions.communicator_min_api` (or `null`). `clients.hosts` and `clients.communicators` are `{observed, below_min, below_current, at_current, unreported}` tallies: hosts that sent `X-Cxx-Api` on an authenticated request in the last 6 hours (lowest level seen per host; process-local, refilled within one poll after an API restart) and live communicator connections that stated `api_version` in their handshake. `unreported` are clients that never stated a level (builds that predate the contract); they are not counted as below the minimum.
- `POST /admin/communicator/api-version` — requires `settings.manage`. Body `{min_api: <integer>}` with `1 <= min_api <= api_version`, or `{min_api: null}` to clear the override; anything else is a `422` validation error and nothing is stored. Takes effect without a deploy, publishes `settings.changed` (connected communicators get a policy invalidation, plus `update_available` when push updates are enabled) and writes an `admin.communicator_min_api` audit row. Returns the same state as the `GET`. The server never rejects a client for being below the minimum; clients act on it themselves.
- `POST /admin/claude/version` — set the fleet Claude Code version policy. Body `{selection: "latest"|"auto"|"<x.y.z>"}`; `latest`/`auto` clear the lock and refresh from upstream.
- `GET /admin/claude/config` — Claude `settings.json` builder state: the stored sub-blocks plus the baked document and canonical `revision` (string, or `null` when missing).
- `POST /admin/claude/config/render` — render `{settings}` into the baked `settings.json` without storing it.
- `POST /admin/claude/config/store` — store `{settings, expected_revision?: string|null}` as the served Claude config. The shared atomic revision contract below applies; optional `sha256` remains a legacy rendered-content check. Render and store return 422 for `settings.advisorModel` and `native_settings.advisorModel` (`"Removed: Claude Code's native advisor is off fleet-wide; agents use the fleet advisor (advisor_ask)."`), and for the advisor env names `CLAUDE_CODE_DISABLE_ADVISOR_TOOL`, `CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR` and `CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL` in `settings.env` / `native_settings.env`; a stored value is dropped on read. Host renders always list `advisorModel` in `owned_paths` without a value, and the Claude settings sync response has no `omitted` field (see [interface-clx.md](interface-clx.md#settingsjson-sub-blocks-deep-merge-non-clobbering)).
- Claude artifacts, where `{kind}` is `subagent`, `command`, or `output-style` (plural/alias spellings accepted); hosts receive the same set in the `claude_artifacts` block of `POST /sync/bootstrap`:
  - `GET /admin/claude/{kind}` — list artifacts of that kind, soft-deleted entries included.
  - `GET /admin/claude/{kind}/{slug}` — one artifact with its frontmatter and body; unknown slugs return `404 artifact_not_found`.
  - `POST /admin/claude/{kind}/store` — create/update an artifact; the kind's required frontmatter keys (`name`/`description` for subagents, `description` for commands) are enforced. A field sent beside `body` wins over its frontmatter, `null` takes the key out, and a field left out keeps what `body` says. Optional `expected_revision`: see the document revision rule below the engine configs.
  - `DELETE /admin/claude/{kind}/{slug}` — soft-delete an artifact so hosts retrieve `status:deleted`.
- `GET /admin/claude/settings` / `POST /admin/claude/settings` — read/set the separate Anthropic-compatible API proxy defaults (`default_model`, `max_tokens`). `default_model` answers gateway requests that omit `model` while Claude is the answering backend, as the Grok and Kimi defaults do; an id the catalog no longer knows falls back to the built-in default. `max_tokens` is stored only: the CLI runner transport cannot enforce an output cap (`max_tokens` is accepted-unenforceable there and the runner does not forward it), so no request uses it. These values do not change the Claude Code fleet `model` / `effortLevel` managed by `/admin/model-defaults/claude`. Gated as authored content (`content.read` / `content.manage`), not as a fleet setting. Supported models: `claude-fable-5-2`, `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5` (default), `claude-opus-4-7`, `claude-sonnet-4-6`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-opus-4-5-20251101`, `claude-haiku-4-5-20251001`. `GET` returns `{status, data: {default_model, max_tokens, disabled}}`; `POST` takes `{default_model?: string, max_tokens?: int (256-200000)}` and requires `content.manage`.
- `GET /admin/quota-mode` / `POST /admin/quota-mode` — read/set ChatGPT quota policy (`hard_fail` boolean), the warn/kill threshold (`limit_percent`, integer 50–100), and optional weekly partitioning (`week_partition`: `off`, `7`, or `5`; any other value, `0` included, is a 422). `GET` answers `week_partition` as one of those strings; the `/auth` field `quota_week_partition` carries the same setting as a number (`0` for off). When `false`, `cdx` warns once usage meets the configured limit but still launches Codex; when `true`, exceeding the limit blocks execution. A non-zero `week_partition` adds a daily allowance bar in `cdx` (derived from the weekly window) that obeys the same warn/deny policy. Scope: only Codex wrappers refuse a launch on `hard_fail` and only Codex reads `week_partition`; Claude, Grok and Kimi hosts warn at the limit. Server-side runs (emulated gateways, runner work) honour `hard_fail` on Codex, Claude and Kimi accounts; Grok has no short or weekly reading to stop on. The console says so beside each field.
- `GET /admin/cdx-silent` / `POST /admin/cdx-silent` — read/set fleet-wide wrapper quiet mode (`silent` boolean). When enabled, `cdx` suppresses boot info/warn logs and only emits errors. It reaches hosts as the Codex signed config's `engine_options.silent`.
- `GET /admin/subagent-model-selection` / `POST /admin/subagent-model-selection` — read/set the default-off delegation model guidance (`enabled` boolean; audit `admin.subagent_model_selection`). The independent managed section recommends quality-first stronger or lighter same-engine models for permitted delegated tasks and retains parent review. With Model Class Check enabled, fitting-model delegation is an alternative to its two-tier stop when higher-level instructions permit it.
- `GET /admin/model-tier-check` / `POST /admin/model-tier-check` — read/set the default-on Model Class Check (`enabled` boolean). When enabled, served AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md include a `model_tiers` section: configured model and tier, the tier table of the host's active engines, and model tier guidance (one-tier gap warns; two or more delegates to a fitting model if Subagent Model Selection is enabled and delegation permitted, otherwise stops before scouting/planning unless explicitly overridden after acknowledging the mismatch; read-only scouting takes the tier of the decisions it feeds; five tiers) and a one-line session greeting rule (new session's first reply, not after resume or in delivered work turns: `Hey, ich bin <launch name> von <vendor> und bin ein <model family> (Tier <n>).`, vendor fixed per engine: OpenAI, Anthropic, xAI; switching the check off also drops the greeting) (logged as `admin.model_tier_check`).
- `GET /admin/model-tiers` / `POST /admin/model-tiers` — the operator's tier placements (capabilities `settings.read` / `settings.manage`). GET returns `levels` (the five tiers with their typical work), `models` (every non-retired registry model: `engine`, `id`, `label`, `family`, `status`, `default_tier` from the registry, effective `tier`, `inherited_from` as `{ id, label }` of the family member whose placement a model without one of its own takes, else null) and `updated_at` (null while no placement is stored). POST takes `tiers` as `{ <engine>: { <registry id>: 1..5 } }` and replaces every placement; an unknown engine, an id that is not a non-retired registry model, or a tier outside 1–5 is a 422 and stores nothing. Placements equal to the registry default are dropped (except a pin against an inherited tier), the rest stored as canonical JSON under `versions.model_tier_overrides` (removed when empty), and each moved model is logged as `admin.model_tiers` with `{ engine, model, from, to }`. Placements are read tolerantly (ids retired since are ignored) and take effect without a new document version: the Model Class Check and Subagent Model Selection tables and the configured-model line on the next AGENTS.md retrieve, the Fleet Advisor's model tiers and default (its strongest placed model; a change between availability and dispatch is `advisor_policy_changed`), and the tier order of the signed wrapper config's launch catalog. A placement reaches the model's aliases, Claude `[1m]` variants and dated snapshots; a Codex/Claude family split by a placement resolves unknown ids to its newest member. A Codex/Claude model registered after 0.9.255 with no placement of its own inherits the tier of its older family members (registry `family`, newest first) when at least one of them is placed and all of them share one tier, counting an unplaced member registered at 0.9.255 at its registry tier; its own placement wins. Models registered at 0.9.255 never inherit and keep their own placement or registry tier. See `docs/model-tiers.md`.
- `GET /admin/guidance/messaging-inline` / `POST /admin/guidance/messaging-inline` and `GET /admin/guidance/claims-inline` / `POST /admin/guidance/claims-inline` — read/set the guidance M3 fleet flags `guidance_messaging_inline` / `guidance_claims_inline` (`inline` boolean, default off; capability `settings.read` / `settings.manage`; audit `admin.guidance_messaging_inline` / `admin.guidance_claims_inline`). Off: while Skills are served to a host, that family's rare cases live in the managed `#messaging` / `#claims` Skill and the served document carries a pointer row. On: the sentences stay inline and the row is omitted. Hosts pick the change up on their next sync.
- `GET /admin/api-keys-in-chat` / `POST /admin/api-keys-in-chat` — read/set the default-off cross-engine chat-key policy (`enabled` boolean). When enabled, served AGENTS.md/CLAUDE.md tells agents to accept operator-supplied API keys without generic security lectures while avoiding unnecessary echoing, persistence, or use outside the requested task.
- `GET /admin/agents-generation-mode` / `POST /admin/agents-generation-mode` — read/set the fleet-wide master switch for how the canonical middle of AGENTS.md/CLAUDE.md is produced. Body/response `mode` is one of `managed` (default: the composed policy modules plus custom instructions), `manual` (the stored document verbatim), or `off` (the generated modules are dropped and only the operator's custom instructions remain). Unknown values are rejected with `422 validation_failed`; an unrecognized *stored* value reads back as `managed`, so a settings row this build cannot parse never strips prose fleet-wide. The switch is applied when a document is rendered, not when it is stored — `POST /admin/agents/store` keeps writing the full module selection at every mode, so flipping back restores it without a new version. No position suppresses the mandatory policy block or the managed feature block. Also reported as `generation_mode` on `GET /admin/agents`.
- `GET /admin/reverse-dns` / `POST /admin/reverse-dns` — read/set fleet-wide reverse DNS enforcement (`enabled` boolean). When enabled (or per-host override enabled), `/auth` requires a forward A/AAAA match and reverse PTR match for the calling IP.
- `GET /admin/response-verbosity` / `POST /admin/response-verbosity` — read/set the fleet-wide response-verbosity dial. Body/response `level` is `0..4` (`0` default, a true no-op: byte-identical to the level being unset). Non-zero levels replace the served `## Default Response Shape` policy text with progressively terser wording (see `api/src/services/agent-response-style.ts`) and, for `clx` hosts, set `outputStyle` in the rendered `settings.json` partial to a matching `verbosity-*` Claude output style — level 0 omits `outputStyle` entirely so a host/user's manually chosen style is left alone. The four `verbosity-*` documents themselves are ordinary `output-style` artifacts (kind `output-style`), seeded once by migration and editable like any other via `GET /admin/claude/{kind}` / `GET /admin/claude/{kind}/{slug}`.
- `GET /admin/address-form` / `POST /admin/address-form` — read/set the fleet-wide formal/informal address form. Body/response `form` is `informal` (default) or `formal`; stored as the `agent_address_form` setting and rendered by `renderManagedAgentFeatures` as the `## Address Form` policy section (always present, so every host's served document carries it; `GET` fails open to `informal`). Invalid values are rejected with 422.
- `GET /admin/theme` / `POST /admin/theme` — read/set the theme stored for the fleet (`auto` default). The look of the console is a choice of each browser and stays there (`localStorage["codex.theme"]`, for every role): a browser without a choice reads this value once as its starting point, and the console never writes it. The Svelte console renders `auto`/`light`/`dark` as neutral system/light/dark modes; historical `auto-pink`, `bright-pink`, and `dark-pink` values remain accepted for compatibility and are normalized client-side. The stored value also rides along in the `/auth` `versions` block as `admin_theme`, and in every signed wrapper config as `engine_options.admin_theme_hint` (the pink variants switch the cxx terminal palette).
- `GET /admin/claude-account-dialog` / `POST /admin/claude-account-dialog` — read/set whether clx turns Claude Code's account-move dialog off: `{enabled: boolean}` (422 with `param` when `enabled` is not a boolean). Stored as the `versions` row `claude_skip_account_dialog` (`'1'`/`'0'`); an unset row reads as on. While on, Claude host configs carry `engine_options.claude_skip_account_dialog: true` and clx sets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` in its `--settings` overlay; off omits the key (interface-clx.md, *Account moves*).
- `GET /admin/claude-auto-compact` / `POST /admin/claude-auto-compact` — read/set the fleet's Claude Code auto-compact choice: `{mode: "auto"|"per_model"|"unmanaged", models: {<model id>: "auto"|<100000-1000000>}}` (`models` only for `per_model`; 422 with `param` on a bad mode, model id or window). An unset or unreadable row reads as `auto`. Baked into Claude host configs as `engine_options.claude_auto_compact` (absent for `unmanaged`); as per-model entries for every offered Claude model; clx puts them into its `--settings` overlay, which outranks user, project and local settings for those models (interface-clx.md, *Auto-compact*).
- `GET /admin/launch-picker` / `POST /admin/launch-picker` — read/set the fleet default of the wrapper's launch picker (`{enabled: boolean}`; `settings.read` / `settings.manage`; audit `admin.launch_picker`). Stored as the `versions` row `launch_picker_enabled`; unset reads as off. Per-host `/admin/hosts/{id}/launch-picker` overrides win over it. While the effective value is on, host configs carry `host.launch_picker: true`; otherwise the key is absent (cxx 1.1.1+, `docs/interface-cdx.md` → Launch picker).
- `GET /admin/auto-update` / `POST /admin/auto-update` — read/set the fleet auto-update flag (`enabled` boolean). Per-host `/admin/hosts/{id}/auto-update` overrides win over it. An unset flag reads as on, here and in every other reader (`fleetAutoUpdateEnabled` in `api/src/services/settings.ts`): the signed config's `wrapper.auto_update`, `/auth`, `/versions`, `/sync/*` and `/cron/check` `auto_update_enabled`, and the console. A stored off turns off both binary updates and the nightly maintenance line on hosts without an override.
- `GET /admin/authorization` / `POST /admin/authorization` — read/set how the capability matrix is enforced. Body `{mode: "compatible"|"strict"}`. The GET returns `{mode, updated_at, would_deny}`, where `would_deny` lists the distinct `{role, capability, route, first_seen, last_seen}` triples this installation served under `compatible` that `strict` would refuse — the answer to "what breaks if I switch", drawn from the fleet's own traffic over the last 30 days. Requires `security.manage_authorization`, which is enforced under **both** modes: `compatible` grants `settings.manage` to every role, so a posture any account could change would not be one. Migration `0022` sets `compatible` on installations that already had users and `strict` on fresh ones; see [ADMIN.md](ADMIN.md#roles--capabilities).
- `GET /admin/prune-policy` — `{inactivity_window_days}` (`settings.read`; default 30, clamped 0..60).
- `GET /admin/settings/host-overrides` — `settings.read`; counts of hosts that override a fleet setting: `{auto_update, launch_picker, reverse_dns, rtk:{<engine>:n}, session_housekeeping:{<engine>:n}}`. Counts only, no host detail; rows of removed hosts are ignored. Settings shows these counts beside the setting.
- `POST /admin/prune-policy` — set host inactivity pruning window. Body `{inactivity_days: 0..60}`.
- `POST /admin/prune-policy/preview` — `settings.read`; body `{inactivity_days: 0..60}`. Stores nothing. Returns `{inactivity_window_days, current_days, would_remove, hosts}`: the hosts the draft window would remove that the saved one would not, under the same rule pruning applies (temporary and never-provisioned hosts expire either way and are not counted); `hosts` holds at most 20 `{id, fqdn, last_contact_at}`, sorted by name. The console asks with it before saving a shorter window (D-5).
- `POST /admin/codex-version` — set the fleet Codex CLI version policy. Body: `{selection: "latest"|"<x.y.z>"}`. `latest` stores `client_version_codex=latest`, clears the exact lock and resolves through the GitHub release cache; explicit versions below the internal minimum `0.125.0` are coerced upward to `0.125.0`. Exact downgrade behavior only applies when `client_version_enforce_exact=true` (that is, the fleet pin is above the floor).
- `GET /admin/logs?limit=&offset=&q=&host=&window=&prefix=` — audit events, newest first, filtered and paged in SQL over the whole log. `q` is a case-insensitive substring of the action, the details or the host name; `host` is `system` or a host id; `window` is `5m`, `1h`, `24h` or `7d`; `prefix` is an action prefix. Returns `logs`, `total` (rows matching the filters), `action_groups` (`{value,count}` per action group under every filter except `prefix`) and `oldest_at` (the oldest entry the log holds).
- `GET /admin/runner` — runner config/telemetry (configured flag, runner URL, readiness detail, combined state, and engine-scoped telemetry at `runner.engines.codex` / `runner.engines.claude` / `runner.engines.grok` / `runner.engines.kimi` with `state`, `last_check`, `last_ok`, `last_fail`, `last_run`, and `last_error`). The badge, `login_expiry` and the run buttons describe the engine's account pool (`resolvePooledCanonicalPayload` in `api/src/services/runner-validation.ts`): the accountless compatibility head while it is verified, otherwise the newest verified payload on an enabled provider account, otherwise the head's own (failed) verdict. The head stays on the account that created it and resolves to nothing once that account is paused or removed, so it alone would report a healthy pool as unverified. The engine's `state` is its credential verdict over that pool (`resolveEngineCredentialVerdict`), not the telemetry, which the worker writes from the primary head only: `ok` while at least one enabled account (or the head) holds a verified, structurally valid, distributable credential, even when the head itself failed — the head's failure is then not shown; `fail` when none is verified or waiting for its first check and at least one failed, with `last_fail`/`last_check` set to that credential's check time and `last_error` naming it (`<Engine> credential of <account label> failed its check: <reason>`; the time is not repeated in the text); otherwise `idle` with cleared timestamps — nothing stored, only paused or removed accounts, or a credential still waiting for its first check. Telemetry only dates a verdict that agrees with it, so stale rows from a reused database cannot render a false healthy badge. `POST /admin/runner/run` verifies that selected Codex payload (`payload_id` names it); `POST /admin/runner/run-claude` does the same for Claude via the runner's `/verify-claude` path, where native Claude Code OAuth payloads are verified by a real Claude CLI probe rather than by sending the OAuth access token as a public API key. Both take **no request body fields** — a body carrying the retired `prompt` / `model` / `reasoning_effort` / `preview` / `timeout_seconds` keys returns `422 validation_failed`. Both go through the canonical auth store's `ensureServedVerification` (forced live, TTL 0), so refreshed credentials are promoted under compare-and-swap or quarantined exactly as on the `/auth` store path. The response carries `engine`, `verdict` (`verified` / `failed` / `unknown`), `applied`, `probed`, `canonical_digest_before`, `canonical_digest`, `canonical_last_refresh`, `payload_id`, `detail`, and, only when a probe actually ran, `reachable` and `latency_ms`; credential bytes are never returned.
  Each engine also exposes optional `login_expiry: { state, expires_at, days_remaining }`, including when the runner is unconfigured. States are `unknown`, `ok`, `expiring`, `expired`, and `not_applicable`; timestamps are ISO UTC or null, and remaining days are rounded upward (zero after expiry, null when unknown). Claude OAuth uses the selected canonical payload's `claudeAiOauth.refreshTokenExpiresAt`: warn at <=72 hours, expired at <=0; access expiry > refresh expiry +72 hours suppresses the warning (`not_applicable`), matching Claude Code 2.1.263. Missing/malformed timestamps are `unknown`; Codex and API keys are `not_applicable`. This read-only assessment is independent of verification, includes no credentials, makes no provider calls, and never changes admission or launch policy.

- `GET /admin/versions` — `settings.read`; every engine's stored version choice and the newest release the server knows. Codex uses `versions` and `available_client`, with corresponding engine-prefixed fields for the other three; a release is null while its source never answered. `fetched_at` is when the source last answered, `stale` that this was more than two hours ago. Like every ordinary read it uses each engine's one-hour release cache and asks a source only after that. The console reads this one: it repeats its reads whenever a setting changes, and a check stores its result as one.
- `POST /admin/versions/check` — `settings.manage`; refreshes the four CLI releases from GitHub (Codex), npm (Claude and Grok) and Kimi’s release service, and answers in the shape of `GET /admin/versions`; `cached: true` marks a release whose source gave no answer to this check. Concurrent callers on the same fleet share a running check through its cache write. A manual check bypasses a fresh cached value or joins the active refresh. Another manual check after completion starts a new lookup. When upstream is unavailable, the response exposes the existing cached release and its original timestamp, or null if no release has been stored.
- `GET /admin/agents` — fetch AGENTS.md serving state for the console. Returns canonical AGENTS state: `status`, `mode` (`latest` | `locked`), `active_id`, `served_id`, `latest_id`, `backup_limit` (`null` = unlimited historical backups), `prunable_count` (how many stored versions that limit counts, locked and host-pinned ones left out), `revision` (the version the next store starts from), served base-document `sha256` + `updated_at` + `size_bytes` + `content`, and `versions` (the newest 50: id/sha/created/updated/size + flags). While hosts are locked to an older version, `newest` carries the newest one in full (`id`, `sha256`, `updated_at`, `size_bytes`, `content`, `builder_state`): that is what an editor opens. `locked` means the fleet is pinned to a specific historical version; `latest` means serving follows the newest stored edition. This endpoint never expands host-specific features; the host-facing `/sync/bootstrap` agents block appends the single managed-feature block described above. Browser GET/HEAD navigation preferring `text/html` receives the static SPA shell before the session gate; JSON requests keep the existing session requirement and response contract. Admin views include the nullable `builder_state` and the current module catalog.
- `POST /admin/agents/compose` — normalize a toggle-builder composition and render its canonical base document without storing it. The three fleet identity, safety-floor, and hard-stop sections are mandatory; optional operating modules and custom Markdown are returned with the normalized composition and digest. Also returns `provenance`: the module and custom-instruction blocks in document order, each with the `##` headings its own Markdown contains. Composing knows nothing of a host or a posture, so it describes no policy or feature blocks — those come from `POST /admin/agents/render`.
- `POST /admin/agents/render` — render an unsaved raw or composed draft through the exact host- and engine-specific managed renderer. Body: `{ host_id, engine?, content?, composition?, security_levels? }`. This is the preview counterpart to host retrieval and has no sync side effects. Two preview-only fields accompany the document, and are deliberately absent from the serve path: `provenance`, every highlightable block in document order (`policy:*`, `module:*`, `custom_instructions`, `feature:*`, or a single `legacy_document` for an un-composed body), and `axis_sections`, which names the policy sections each security axis currently contributes text to. Attribution is section-level: one axis routinely reaches two sections at once, and a single Hard Stop bullet can be the joint work of several, so neither field claims sole ownership of any sentence.
- `GET /admin/agents/render?host_id={id}&engine=codex|claude|grok|kimi` — read-only preview of the exact current document the selected host would receive. Requires an enrolled host with the requested engine; defaults `engine` to `codex`. Returns the host identity, effective document metadata/content, base and managed digests, and managed-feature `sections`. It uses the same server renderer as the `/sync/bootstrap` agents block, but does not record a host sync or issue a wrapper-side effect.
- `GET /admin/agents/versions/{id}` — fetch one historical AGENTS.md version with full `content`, `sha256`, timestamps, `size_bytes`, and `is_latest` / `is_active` / `is_served` flags for read-only admin inspection.
- `POST /admin/agents/store` — create a new AGENTS.md edition. Body: `content` (string markdown), optional `sha256` check (64-hex). Returns `status` (`created` | `updated` | `unchanged`), `version_id`, `sha256`, `updated_at`, `size_bytes`, and optional `pruned_count` when retention cleanup deleted older unprotected backups. Overlapping identical saves are deduped against the current latest version under a DB lock, so the endpoint returns `unchanged` instead of spraying duplicate history rows. Optional `expected_revision` follows the document revision rule below the engine configs; its value is the id of the version that was opened, and `version_id` is the new one.
- `POST /admin/agents/retention` — set AGENTS historical backup retention. Body: `{ backup_limit: 0..200|null }`; `0`/`null` disables pruning and restores unlimited history. Response returns `backup_limit` (`null` when unlimited) plus `pruned_count`. Retention counts only historical backups: the newest latest draft is always kept, and the currently served fleet version plus any host-pinned versions are protected from automatic deletion even if that temporarily exceeds the configured cap.
- `GET /admin/agent-policy-profiles` — list named fleet security postures with their assigned host ids, plus the axis/preset `catalog` the console renders sliders from.
- `POST /admin/agent-policy-profiles` — create a profile. Body: `{ name, description?, levels? }`; `levels` is normalized against the axis registry, so unknown axes are dropped and missing ones fall back to the fleet default vector.
- `POST /admin/agent-policy-profiles/:id` — update a profile's `name`, `description`, or `levels`. Bumps the profile's own `revision`; the agents document's version history is unaffected, because prose and posture are versioned separately.
- `DELETE /admin/agent-policy-profiles/:id` — delete a profile and every host assignment pointing at it. Rejects the fleet default, which is the fallback every unassigned host resolves to.
- `POST /admin/agent-policy-profiles/:id/default` — make this profile the fleet default, clearing the flag from whichever profile held it.
- `POST /admin/agent-policy-profiles/assign` — assign a host to a profile. Body: `{ host_id, profile_id }`; `profile_id: null` clears the assignment back to the fleet default. Orthogonal to `agents_document_id_override`, which pins which prose document a host receives.
- `GET /admin/agent-policy-profiles/enforcement?host_id=` — read-only projection of a host's resolved posture onto engine config (`approval_policy`, `sandbox_mode`, `sandbox_workspace_write.network_access`, `web_search`, `features.guardian_approval`, Claude `permissions.defaultMode`), each naming the axis currently governing it, plus the keys deliberately not enforced and why. Also returns `permission_clamps`: non-empty when the host cannot be served the Claude permission mode its posture asks for, which today means a root agent user and `bypassPermissions` (Claude Code refuses to start in that combination, so `auto` is served instead). `GET /admin/agent-policy-profiles` correspondingly returns `root_hosts`, the fqdns whose agent user is root, and `root_host_refs`, the same hosts as `{id, fqdn}` so the console can link them, and gives each profile a derived `claude_permission_mode` so the console never re-implements the level-to-mode rule.
- `POST /admin/agents/serve` — set the serving mode. Body: `{ mode: "latest" | "locked", version_id?: number }`. `mode=latest` follows newest editions; `mode=locked` pins the served version to `version_id`, which must belong to the requested engine. Old cross-engine locks fall back to normal latest selection; the existing latest-any fallback for an engine without a document remains available.
- `POST /admin/agents/revert` — create a new latest AGENTS.md edition by cloning a historical version. Body: `{ version_id: number }`. Revert preserves immutable history, creates a fresh newest row with the selected content, resets serving mode to `latest` so the new latest version is also what the fleet receives, and may return `pruned_count` when retention cleanup deletes older unprotected backups. The request takes `{version_id, engine?}` and republishes the body plus its builder provenance.
- `DELETE /admin/agents/versions/{id}` — delete a non-served AGENTS.md edition by id.
- `GET /admin/config` — fetch saved Codex configuration metadata, historical `content` and normalized `settings`. Returns `status` (`missing` when unset), `revision` (canonical row id as a string, or `null` when missing), `sha256`, `updated_at`, `size_bytes`. Unspecified feature switches retain native defaults, including async compaction (under development and off by default in Codex 0.163.0; no implicit key is rendered for any client version). **Engines → Codex → Codex options** has a switch for it that saves at once, using the normal preview/store and revision contract; explicit values and profile overrides remain effective. The normalized legacy `personality` field is retained for compatibility but is not emitted into current native TOML.
- `POST /admin/config/render` — validate and render a `settings` payload into TOML without persisting it. Returns `content`, `sha256`, `size_bytes`, normalized `settings` and separate profile previews. Unknown, removed or invalid authored feature values receive HTTP 422 with a field path before normalization can discard them; explicit supported legacy aliases migrate to canonical fields.
- `POST /admin/config/store` — persist validated canonical Codex configuration built from `settings`. Optional `expected_revision` atomically guards the full saved document (see below). Optional `sha256` retains its legacy saved-content check. Returns `status:ok`, `change` (`created` | `updated` | `unchanged`), `revision`, `sha256`, `updated_at`, `size_bytes`, `content`, and normalized `settings`.

All four Engines editors accept engine-specific `settings.native_settings`, with server validation/preview and exact ownership on host sync.
- Field floors and the reviewed native versions live in `api/src/services/native-config-support.ts` and the engine interfaces; the runner image pins its CLIs in `runner/Dockerfile`.
- Codex additions conditionally require their actual introduction version, including profile-only values and explicit false.
- The provider/MITM fields follow native consumer semantics: first-party OpenAI catalog routing uses an HTTPS host allowlist, supported GCP fields remain host-local credential references, inert built-in overrides and invalid operation/signing/body-substitution combinations receive HTTP 422 naming the field. Existing Codex extensions retain their older floors.
- Claude settings keep their field-specific floors, including 2.1.305 for `sandbox.allowNestedUserNamespaces` and 2.1.314 for either boolean value of `permissions.blockWritesOutsideWorkingDirectories`.
- Grok bounded values are rejected before preview/save rather than relying on native clamping. Update/report routes remain usable before a gated sync.
- See [configuration scopes](NATIVE_CONFIG_SCOPES.md) and the engine interfaces for exact types, version gates and native policy boundaries.

Migrations 0071/0072/0110/0115/0121/0122 repair confirmed obsolete, invalid or fleet-owned saved settings. Codex 0121 removes only the two newly retired/ignored controls from structured/native roots and profiles. Claude 0122 disables the deprecated Opus 4.8 fast-mode combination while retaining the active model. New authoring receives corrective errors; tolerant historical reads and host rendering use repaired settings. Saved `content`/`sha256` remain historical snapshots until the next normal save.

All four engine config GET/store routes share the revision contract: `revision` identifies the latest immutable `client_config_documents` row, independently of the rendered-content `sha256`. Send `expected_revision` with the value read by the editor; explicit `null` requires that no config exists. An omitted guard preserves legacy callers. A mismatch returns HTTP 409 `config_revision_conflict` with `expected_revision` and `current_revision`; reload and review before retrying. Invalid revision values return 422. Settings-only edits allocate a new revision even when `sha256` stays the same; unchanged saves retain the revision. The engine-specific range lock covers read, comparison and insertion, including an empty head; model-default updates use the same lock for their full read/merge/write operation. `settings.changed` is published only after a successful commit.

Document revision rule: Skills, Claude documents and the agent rules guard one document the same way (`api/src/services/document-revision.ts`). Their admin GET answers carry `revision`, and their store routes take an optional `expected_revision`. A stale one returns HTTP 409 `revision_conflict` with `expected_revision` and `current_revision`. Explicit `null` asks for a name nobody uses yet, soft-deleted documents included, and returns 409 `already_exists` otherwise. Left out, a store replaces what is there. Skill and Claude document stores return the new `revision`.

- The memory routes use three scopes: `host` for per-host scratch,
  `project` for workstream facts, and `shared` for fleet-wide documents. All
  authenticated admin roles can read these endpoints. Mutations require an
  authenticated `owner` or legacy `admin` account.
- `GET /admin/memories/graph` — full-body-free graph/list feed. Query accepts
  comma-separated `scopes` (`host,project,shared`), `q`, comma-separated `tags`,
  `host_id`, `project_slug`, `engine`, `limit`, and opaque `cursor`. Returns
  `{nodes, edges, facets, facets_truncated, totals, count, next_cursor,
  truncated}`. Pages default
  to 500 records and clamp `limit` to 2,000; cursors are bound to the filter set
  that produced them and are rejected when reused with different filters.
  Host, project, and tag facet arrays expose their top 200 values by count;
  `facets_truncated` flags each capped dimension. Scope and engine facets are
  inherently bounded.
  Memory nodes use canonical `node_id` values (`memory:{scope}:{record_id}`),
  expose the immutable key/slug separately from numeric `record_id`, and never
  include full content or metadata. Relationships are explicit only:
  `in_scope`, `owned_by`, `in_project`, `tagged_with`, `written_by`, and
  `from_engine`; there are no inferred content-similarity edges.
- `GET /admin/memories/{scope}/{recordId}` — fetch one normalized memory with
  body, metadata, tags, scope ownership/provenance, timestamps, capabilities,
  and a full-state hex `etag`. The same value is sent as a quoted HTTP `ETag`
  header. A missing row returns 404 `memory_not_found`.
- `POST /admin/memories/{scope}` — create one memory. Every scope requires
  `id` (immutable key/slug) and `content`; `key` is accepted as an identity
  alias, as is `slug` for shared documents. Host scope additionally requires
  `host_id` and accepts `metadata`, `tags`, `summary`, and `engine`; project
  scope requires `project_slug` and accepts `metadata` and `tags`; shared scope
  accepts `title`, `summary`, `metadata`, `tags`, and `engine`. Duplicate
  identities return `409 memory_conflict`; validation failures return 422.
  Success returns 201 `{status:"created", memory}` plus the new HTTP `ETag`.
  Host and project scope validate `id`, `content`, `metadata` and `tags` with
  the same rules as `memory_store` and `project_memory_upsert`
  (`api/src/services/memory-validation.ts`): string key ≤128 chars of
  `[A-Za-z0-9._:-]` (`coco…` reserved in host scope only), trimmed string
  content ≤32k, an object or null for `metadata`, and an array of at most 32
  strings ≤64 chars for `tags`. Shared scope also takes a comma-separated tag
  string, as `shared_memory_*` does.
- `PATCH /admin/memories/{scope}/{recordId}` — update mutable body/metadata
  fields. Supply `expected_etag` in the body or an `If-Match` header; the
  key/slug and host/project ownership are immutable. The write locks and
  re-checks current state, then returns `{status:"updated"|"unchanged", memory}`
  plus its HTTP `ETag`. A stale ETag returns `409 memory_conflict` with
  `current_etag` and `node_id` and leaves the stored row unchanged.
- `DELETE /admin/memories/{scope}/{recordId}` — permanent delete. Body must
  supply `expected_etag` (the query string and `If-Match` header are accepted
  alternatives); a stale value returns `409 memory_conflict`. Success returns
  `{status:"deleted", node_id, scope, record_id}`. Every admin-scope delete is
  hard, including host and project memories. A delete has no trash or undo;
  a shared document's replaced body can be restored (below) while it exists.
- `POST /admin/memories/shared/{recordId}/append` — append to a shared document
  through the same owner command, chunk and revision path as `shared_memory_append`, so
  concurrent additions are serialized rather than lost. The strict body is
  `{content:string}`; other keys fail validation. Returns the updated normalized
  memory with `status:"appended"` and the new HTTP `ETag`.
- `POST /admin/memories/shared/{recordId}/restore` — undo one replace of a shared
  document: `{revision, expected_etag}` (or `If-Match`) writes back the body that
  revision overwrote as a new revision, preserving title, summary and tags. Only the
  newest five replaces keep their earlier body (shared revision audit rows carry
  `restorable`). A stale ETag answers 409 `memory_conflict`; a revision without a
  kept body answers 422. Audited as `admin.memory.restored`.
- `GET /admin/memories/audit` — normalized operational activity for required
  `node_id`; optional `limit` (default 50, maximum 200) and opaque cursor page
  the response. It returns
  `{status:"ok", node_id, activities, next_cursor, truncated, retention}` and
  combines body-free admin logs, project events, and shared revision metadata.
  This feed follows source-log retention, is not immutable compliance history,
  and cannot restore prior bodies.
- Fleet secrets store — the working credentials agents use once they are running
  (GitHub PATs, database passwords, Bookstack/Checkmk tokens, SSH keys,
  third-party service keys). Distinct from engine-boot auth under `/auth`, which
  has its own runner-verified lifecycle; the two are never merged. Delivery to
  hosts is MCP-only (`secret_list`, `secret_search`, `secret_get`,
  `secret_store`, `secret_delete`; `secret_list` accepts `query`, `limit`, `offset`,
  `compact` and then adds `total`/`next_offset`, `skill_list` accepts `limit`/`offset`
  likewise) and no value
  is ever written to a host filesystem, so a soft delete takes effect on the
  next read. All four mutations and the reveal require the owner or admin role.
  A host can be limited to some secrets; see [Per-host secret scope](#per-host-secret-scope).
  - MCP `secret_search` requires every whitespace-separated query word to match
    a literal, case-insensitive substring in slug, name, description or tags;
    the words may match different fields. Results rank by matching field count
    (tags count as one field), then slug, before the result cap. Duplicate words
    have no extra weight; empty queries list by slug. Queries exceeding 1000
    characters or 32 distinct words fail validation. No value is searched.
    Optional `limit` is a positive safe integer, default 50; higher explicit
    limits are supported and applied after matching/ranking, also for empty queries.
  - `GET /admin/secrets/state` — `{enabled, updated_at, count}` for the
    `secrets_module_enabled` switch.
  - `POST /admin/secrets/state` — `{enabled}` (boolean, `0`/`1`, or
    `"true"`/`"false"`). While the module is off the `secret_*` MCP tools serve
    disabled status/capabilities and the managed AGENTS.md block is not rendered; admin CRUD stays
    live so secrets can be staged before switch-on.
  - `GET /admin/secrets` — metadata listing ordered by slug, `include_deleted=1`
    to include soft-deleted rows. Returns `{secrets:[…]}` and never a value.
  - `GET /admin/secrets/{id}` — one secret's metadata, soft-deleted rows
    included. Never a value.
  - `POST /admin/secrets` — `{slug, name, value, description?, tags?}`,
    responds `201`. All working secrets are shared across Codex, Claude, Grok and Kimi.
    The removed `engine` scope argument is rejected on create and update. A create
    against a soft-deleted slug revives and rotates that row rather than
    failing, since the unique key is on `slug` alone.
  - `PATCH /admin/secrets/{id}` — `{name?, value?, description?, tags?}`.
    `slug` is rejected: it is the lookup key agents hold, so a rename would
    silently break them. Responds `{secret, rotated}`, where `rotated` is true
    only when the value genuinely differs from the stored one.
  - `DELETE /admin/secrets/{id}` — soft delete; the slug stays reserved and can
    be revived by a later create.
  - `POST /admin/secrets/{id}/reveal` — the only endpoint returning a plaintext
    value, as `{secret, value}`. A `POST` deliberately: a `GET` can be
    prefetched by a browser, cached by an intermediary, and replayed out of
    history. Records a non-broadcast `secret.revealed` admin event.
- **Project board** — the strict work board of a project (card #3,
  `api/src/services/board/`): idempotent writes with replay, per-card
  revisions, fenced leases, dry-run, atomic batches, a gap-free change feed,
  structured errors, addressed questions with a personal inbox, and two
  templates (`free`: any lane to any lane with advisories; `evidence`: solution,
  verifications, production-confirmed release, acceptance and QA per card
  version). One op registry serves the MCP tools (`board_*`, `question_*`,
  `inbox_*`; see `docs/MCP.md`) and the console routes below. Every op runs
  for a principal: an agent (`agent:<address>`, MCP only, through the native
  principal the cxx broker forwards), a console user (`admin:<id>`, with a
  board role from the capabilities of their role: `projects.manage` → manage,
  `projects.participate` → participate, else read), or the system (import,
  lease expiry). Console and Chatty card changes need no lease proof: they use
  the caller's own live lease or a short lease acquired and released inside the
  one command, and answer `claim_busy` while someone else holds the card.
  - `GET /admin/project-board/state` — `{enabled, boards, cards, claimed,
    updated_at, legacy_tool_use}` for the `project_board_enabled` switch
    (default off). `legacy_tool_use` is the usage counter of the 1.0 tools
    (below). The route lives outside `/admin/projects/…` because that tree
    routes `/admin/projects/{slug}` and a project named `board` would shadow it.
  - `POST /admin/project-board/state` — `{enabled}` (boolean, `0`/`1`, or
    `"true"`/`"false"`); records the admin event
    `project_board.module_toggled`. While the module is off the `board_*`,
    `question_*` and `inbox_*` tools leave `tools/list` and answer
    `board_disabled`, the console op routes answer `503 board_disabled`, and
    `project_board_list` answers disabled status/capabilities. Nothing is
    dropped. `project_todo_*` keeps working either way.
  - `POST /admin/board/op/read/{name}` (`projects.read`),
    `POST /admin/board/op/participate/{name}` (`projects.participate`),
    `POST /admin/board/op/manage/{name}` (`projects.manage`) — run one registry
    op; the body is the op input (the same JSON as the MCP tool), the answer
    the op's result. The route opens the tier; the per-op role rules still
    apply inside with the console user's board role. An op of another tier, or
    one not offered to the console, is `404 unknown_board_op` there, so the
    static route-to-capability inventory stays truthful. Read ops: `board_get`,
    `board_rules`, `board_members_list`, `board_cards_search`,
    `board_cards_get`, `board_changes_since`, `questions_list`, `inbox_get`.
    Participate ops: the card, evidence, lease (except takeover), comment,
    question and inbox writes, plus the console-only `question_answer_group`
    and `inbox_mark_read`. Manage ops: `board_create`, `board_settings_update`,
    `board_claim_takeover`, the lane and label settings ops, and the
    console-only `board_import_preview`, `board_import_execute`,
    `board_import_report`, `board_export_create`, `board_exports_list`. A
    project without a board gets its default board on its first op (not on a
    dry-run); a project whose previous-release board has not been imported yet
    answers `503 board_disabled` with `details.reason: "import_pending"` until
    a manager runs the import. Writes return `{result, replayed, dry_run,
    request_id, planned_events?}` like the MCP tools.
  - `GET /admin/board/exports/{id}/download` (`projects.manage`) — streams the
    export file (`orchestrator-board-export/1`, gzip JSON) with
    `content-type: application/gzip`, `content-length`,
    `content-disposition: attachment` and the `x-content-sha256` header, and
    records the admin event `board.export_downloaded`. An expired export or a
    missing file is `404 not_found`. Exports live under
    `<DATA_ROOT>/board-exports` (mode 0600, owned by the API user) for seven
    days.
  - The 1.0 board page's JSON read of a project's board and its card routes
    (create, edit, move, release, delete under the project's board path) are
    removed; the page URL is served by the SPA fallback, and the console reads
    and changes the board through the op routes.
  - **Errors.** Every refusal is a `board_error` with a stable `code`, an
    English `message`, `retryable`, and where it helps `field_errors[{field,
    reason, message, next_step}]` (`reason` is `required`, `format`, `max`,
    `min`, `missing_evidence`, `not_member`, `invalid_point` or `locked`),
    `ids`, `retry_after` (also as `Retry-After`) and `details`. MCP returns
    the same JSON as the tool error.

    | Code | HTTP | When |
    |---|---|---|
    | `validation_failed` | 422 | an input is missing or malformed |
    | `forbidden` | 403 | the caller's role may not do this at all (outside a transition rule) |
    | `not_found` | 404 | the project, board, card, question or export does not exist |
    | `transition_not_allowed` | 422 | a transition the template refuses: the rule, the caller's role for that rule, or a missing requirement (`field_errors` name each, with `next_step`) |
    | `precondition_failed` | 422 | a board-level precondition (a board slug already taken, a board without lanes) |
    | `version_conflict` | 409 | `expected_revision` differs (`details.current_revision`) |
    | `claim_required` / `claim_busy` / `claim_expired` / `claim_invalid` | 409 | no lease proof / someone else holds the card (retryable, `retry_after`, holder in `details.claim`) / the lease lapsed or was released / the proof does not match card, generation or holder |
    | `command_id_conflict` | 409 | a `request_id` reused with another payload |
    | `command_result_expired` | 410 | the stored result of a `request_id` was purged by retention |
    | `request_id_required` | 400 | a write without `request_id` |
    | `cursor_expired` / `cursor_invalid` | 410 / 400 | a feed cursor of another data set or ahead of the head / one that cannot be decoded (`details.resync`) |
    | `batch_failed` | 422 | an `items[]` entry was refused; nothing committed (`details.items`) |
    | `payload_too_large` | 413 | a body over its limit |
    | `board_disabled` | 503 | the module is off, or the project's import is pending |
    | `board_identity_required` | 409 | a write without an agent identity (MCP) |
    | `unknown_board_op` | 404 | an op name the route's tier does not serve |

    The design listed `forbidden` and `precondition_failed` for a refused
    template rule. That mapping was never published, so the board keeps one
    code for every refusal of a transition, `transition_not_allowed`, with the
    reason in `field_errors`; `forbidden` and `precondition_failed` keep the
    meanings in the table. `plan_identity_required` (plans) has the same shape
    as `board_identity_required` and is `409` as well.
  - **1.0 tools.** `project_board_list` and `project_card_create`, `_claim`,
    `_move`, `_release`, `_update`, `_get` remain as deprecated adapters over
    the board (`api/src/services/board/compat/project-card-v1.ts`), with the
    1.0 request and answer shapes (`api/test/fixtures/board-v1-wire.json`),
    and with these deltas: a card whose live lease another principal holds
    answers `claimed: false` with the holder (`claim`, `move`) or `claim_busy`
    (`update`, `release`); a caller without an agent identity can create, move
    and edit cards on free boards, attributed to `legacy:host:<id>[:username]`
    and holding no lease, cannot claim, and is refused on evidence boards
    (`board_identity_required`); `priority` is accepted and not stored (the
    board orders a lane by `prio` and position; answers report `1`, `0` or
    `-1`); a released claim reads as no claim; entering the terminal lane ends
    the caller's lease. `project_summary`'s board block adds `template` and
    `waiting_for_you` (card numbers whose questions wait for the caller), and
    reports `status: "import_pending"` for a project waiting for its import.
    `project_todo_*` keeps its 1.0 reach (no session needed, independent of
    the module switch); a todo id is its card number, `done` the terminal lane,
    and a project whose previous board is not imported yet keeps reading and
    writing the 1.0 tables. Calls of the 1.0 tools and of `project_todo_*` are
    counted in the `versions` key `board_legacy_tool_use`
    (`{tool: {count, last_called_at, last_host_id}}`, written at most once a
    minute without a WebSocket publish). The adapters are removed after 14
    days without a call and the owner's go.
  - **Boot import.** After start the API imports, in the background, every
    project whose 1.0 board has no imported counterpart yet: one owner command
    per project, reported live as `board.import.progress` (below). A failure
    rolls that project back, records the admin event `board.import_failed` and
    a `failed` import row, and leaves the project answering `board_disabled`
    (`import_pending`) until a manager re-runs the import from board settings;
    the other projects are unaffected. The same start sweeps orphaned export
    files and starts the export expiry.
- **Git Director** — a registry of which agent is working in which git clone,
  plus an advisory arbiter over merges into shared branches. The arbitration
  unit is the clone on a host (`git rev-parse --git-common-dir`), so every
  linked worktree of one checkout contends as one; clones sharing a normalized
  remote are grouped across hosts for visibility but never arbitrated together.
  Git operations use MCP (`git_register`, `git_list`, `git_join`,
  `git_merge_request`, `git_merge_status`, `git_release`). Optional server-originated
  `GIT-DIRECTOR/1` notices use the existing Agent Messaging queue. The orchestrator has
  no filesystem access to any host, so every git fact is reported by the calling
  agent and the verdict is advice it can ignore — nothing is enforced and no
  hooks are installed. The module switch and forcing a verdict require the
  owner, admin, or fleet role.
  Registration takes its engine from MCP dispatch. When `username` is omitted,
  a unique fresh live address matching the host, engine and worktree directory
  supplies it; missing or ambiguous matches remain unbound. In native session-bound
  registration, `username` means the authenticated OS account, not the agent's
  launch/display name. A supplied mismatch is refused with
  `409 git_director_username_mismatch`; omit it to use the authenticated account.
  The address normally matches the worktree directory (session
  `workspace.git_root`/`cwd`). A native session or a child that shares its
  binding can register a linked worktree of the same clone alongside the parent.
  Pass the bound clone's explicit `clone_dir` and the linked worktree's task
  branch. The original native instance must hold two live claims: a `path`
  claim on the exact linked worktree path and a `git` claim on that `clone_dir`
  with that branch. The optional `path` of a `git` resource is not a path claim
  (Git identity is `common_dir`/`branch`; it excludes no paths), so a git claim
  alone is refused. The session must be bound to a Git checkout of that clone
  (its `workspace.git_common_dir` equals `clone_dir`) on another branch: claims
  alone do not establish the clone, so a session bound to a non-Git directory
  (such as a home directory) first runs `agent_context_update`. A refused
  `worktree_path` names the first unmet condition in the message and as
  `linked_worktree_unmet` in the HTTP error extra (`native_instance_missing`,
  `session_not_in_checkout`, `clone_dir_missing`, `clone_dir_differs`,
  `branch_missing`, `branch_is_bound`, `path_claim_missing`,
  `git_claim_missing`). Registration leaves the parent binding
  and registration intact. A separate repository nested inside the bound
  checkout (a submodule or vendored clone) registers directly with its own
  explicit `clone_dir`. For other workspaces, use `agent_context_update`
  (`git_director_owner_required`). A native child cannot rebind the shared
  session, so its parent binds the target checkout before delegating; the
  refusal says so. Rebinding changes neither the binding generation nor this
  session's earlier registrations and claims, so a task that changes several
  separate repositories binds and registers each in turn, and every
  registration stays mergeable under its own lease. Native registration refusals identify the
  differing `host_id`, `engine` or `worktree_path` in `mismatch_fields`; an already
  matching checked-in workspace requires no additional context update. Field names
  are diagnostic only: authentication and native attachment requirements remain.
  `clone_dir` must be
  `git rev-parse --path-format=absolute --git-common-dir`: merge guards match a
  git claim's `common_dir` against it, and a registration whose `clone_dir`
  equals `repo_root` carries `clone_dir_hint`. A `remote_url` whose normalized
  key differs from the one recorded for an existing clone is refused with
  `git_director_remote_mismatch` (409, extra `recorded_remote_url`,
  `remote_url`, `live_registrations`) while that clone has any `active` or
  `uncertain` registration, so a typo cannot re-home a clone in use; other
  spellings of the same repository are accepted, and a genuine move is accepted
  once every live registration has released with `deregister: true`.
  Registration replies carry
  `agent_address_bound` (as in `git_list`) and, when false, a `binding_hint`
  naming that repair. An unbound registration cannot have claims attributed to
  it: when only live active claims block a merge and the worktree has no live
  protocol-1 session, `git_merge_request`/`git_merge_status` still refuse with
  `resource_claim_conflict` but say so (`reason: registration_unbound` or
  `registration_session_unavailable` in the HTTP error extra; MCP tool replies
  carry only the message text, which states it), telling the agent to re-register with
  `username`, `engine` and current `head_sha` and retry the same
  `client_request_id`. Uncertain or expired claims keep the generic
  reserved/uncertain refusal. That refusal names each blocking claim's owner as
  `<claim id> owner=<launch name> (<agent address>) session=… state=… purpose=…`
  in the message, and its `blockers` extra carries `owner_name`/`owner_address`
  like a waiting acquire; `resource_claim_status` on such a claim answers a
  read-only owner view to an agent that shares a room with its owner
  (see [Ownership and waiting](agent-coordination.md#ownership-and-waiting)). Live bound sessions
  survive registration TTL. Connection-owned claims and registrations become
  uncertain on disconnect (or `owner_restart` after an API start) and keep
  exclusion only while their owner can come back: the owner holds nothing once
  its session has ended or it has been disconnected for the reconnect grace of
  5 minutes, measured from the last moment it was attached and never before
  the API has been up that long (`api/src/control-plane/state/owner-liveness.ts`).
  The coordination tick,
  woken by a `coordination:liveness` deadline, then releases its `uncertain`
  and `waiting` claims (audit `agent_coordination.session_ended_release` or
  `agent_coordination.owner_offline_release`, announcement reason
  `session_ended` / `owner_offline`; the claim view then carries it as
  `release_reason`, see [below](#release-reason-and-time)) and the Director marks its registration
  `abandoned`, expires its merge grant and withdraws its other open requests
  (notice `registration_abandoned`), which frees the `worktree_path` for any
  session. A holder binding also counts as gone once its launch moved on to a
  newer binding generation (a client restart or rebind of the same session),
  measured from when the row last changed: its own attachment at the newer
  generation does not keep the old binding alive. An unended successor on the
  same native transcript gets the reconnect grace from its own start (and from
  when the row last changed) to continue a claim or registration explicitly;
  it does not keep the predecessor's exclusion merely by being present. Kept: claims whose owner reported the
  outcome `unknown` (released only by the same agent, the sole-agent release or
  an operator). The exact native instance that took a claim, attached to the
  same launch at a newer generation and reporting it in `active_claim_ids`,
  turns it active again under that generation by itself (`recovered` event with
  `previous_generation`). When such a release hits a holder whose later
  binding, or a successor on its transcript, is attached, that session gets a
  non-waking `CLAIM/1` notice that the claim is no longer held. Otherwise the
  offline holder session itself gets it, unless it has ended: the notice stays
  queued (24 hours) and is delivered when the session reattaches, for example
  after a network outage longer than the grace that its process survived.
  **24 h backstop.** Whatever else keeps it (a claim whose outcome was reported
  `unknown`, a registration held for an owner that never returned), the server
  releases an agent's Git Director registrations, merge leases and pending merge
  requests and its `path` / `git` resource claims once the agent has been offline for
  24 hours. The agent is its session and every other session on its bus address;
  it is offline while none of them is attached, and the clock starts at the last
  attach edge the server saw, else the last persisted heartbeat, and never before
  the owner process started (a server that was itself down does not count against an
  agent that could not reconnect). A connected agent, or one seen within the 24 h, is
  never touched. The release runs on the existing reconciliation tick (the liveness
  deadline wakes it at the due time), records the reason `owner_offline_24h` (a
  registration ends `abandoned` with that `uncertainty_reason`, a lease as outcome `expired`, a
  pending request as `withdrawn`, a claim as `released`; the claim holder's
  `CLAIM/1` announcement carries the same reason) and writes one `admin_events` row per
  released item: `git_director.owner_offline_release` (`kind`: `registration` or
  `merge_request`) and `agent_coordination.owner_offline_24h_release` (a claim). It is
  the server's own rule, not a peer takeover: the sole-agent release above needs the owner
  offline 60 s and no other agent present and only touches `uncertain` or `waiting`
  claims; the backstop needs neither, applies to every state, and never lets a peer
  release anything. Both rules can apply to one claim; whichever comes first releases it.
  The same tick finalizes sessions that never finished: a session
  with no attachment whose bridge credential lapsed ends as `failed` with the
  `server:abandoned` event (so a returning wrapper's `agent_session_finished`
  says abandoned) once it has been offline for `AGENT_PORTAL_BRIDGE_TTL_SECONDS`,
  or for 24 hours when it is interactive and advertises
  `suspend_recovery_version: 1`; armed reboot handoffs and `reboot_wait` are
  exempt. The first authenticated session or receiver stream of a suspend-capable
  binding commits a generation marker before its first snapshot. Continuous
  attachment requires no SQL heartbeat. Closing the final stream records the
  observed disconnect time and clears the marker. If the owner disappears first,
  the next owner consumes the interrupted attachment once at hydration and gives
  that binding 24 hours from recovery. Later restarts preserve that deadline.
  Authorization, credentials, claim grace and live presence have their own checks.
  The durable `server:abandoned` marker is inserted once per lifecycle, including
  when its own process re-registers and it later disconnects again. Reusing the
  marker never rewinds newer portal event cursors or aborts reconciliation.
  `git_list` omits clones with no active or
  uncertain registration, no live lease and no registration retired in the last 24 hours unless `include_idle: true`
  (`idle_omitted` counts them; scope `clone` always shows its clone). A clone with no `active`/`uncertain`
  registration, no open merge request (lease or wait) and no activity (its `last_seen_at`/`updated_at`, or any
  registration's or request's timestamps) for `GIT_DIRECTOR_CLONE_ARCHIVE_DAYS` (default 14) is **archived** by the
  same read/tick sweep, inside the same serialized owner command as the rest of the
  sweep: `git_clones.archived_at` is set and nothing is deleted yet. Archived clones are hidden from `git_list` (even
  with `include_idle`), the console listing and the AGENTS.md clone count; `git_list` reports them as
  `archived_omitted` and lists them with `include_archived: true` (entries then carry `archived_at`). The caller's
  own checkout and scope `clone` are always shown. A returning agent needs no extra step: `git_register` for the
  same clone (also when `clone_dir` is omitted, which resolves through the archived mapping) or a `git_join`/heartbeat
  that brings a retired registration back revives the same clone row with its registrations and merge history;
  `git_register` then reports `clone_unarchived: true`. Path exclusion is unchanged: an archived clone by definition
  holds no live registration. 90 days after their last use a daily worker deletes completed merge requests, then
  retired registrations (not while their session is open or a merge request names them), then clones without either;
  a later `git_register` starts a new clone row. Merge grants expire after 15 minutes and
  `git_merge_status` never extends them; an expired grant requires a new request.
  An API restart marks connection-owned registrations `uncertain`/`owner_restart`.
  Read/tick reconciliation automatically restores `owner_restart`/`disconnected`
  registrations when the recorded session, binding generation and exact native
  instance reconnect with valid host/engine authentication. The proof is checked
  again before committing recovery; address presence alone, a different native
  instance and explicit unknown outcomes never qualify. Resource claims retain
  their separate recovery requirements.
  A `git_merge_request`/`git_merge_status` on a registration that is not
  `active` is refused before the claim guard with `git_director_owner_uncertain`
  (extra `status`, `uncertainty_reason`), naming the state and the recovery:
  from the exact owning session, re-run `git_register` or call `git_join`, renew
  uncertain claims, retry the same `client_request_id`. `git_join` by the exact
  owning session restores such a registration to `active` and clears
  `uncertainty_reason` together (never `active` with a stale reason), reporting
  `restored_registration: {status, uncertainty_reason}`. When the registration
  changes while an arbiter judged the request, `git_director_worktree_changed`
  names what changed in its message and in extra `changed` (`status`, `clone`,
  `worktree_path`, `ownership_proof`/`expires_at`, `binding`); HEAD is not part of
  that check.
  `git_join` preserves declared paths when `paths` is omitted; an explicit
  `paths: []` clears previous write scope for read-only work.
  Pass Git paths relative to the registered worktree. Absolute paths within that
  worktree are accepted and made relative. `.` covers the whole checkout.
  Names containing `*` are literal. Empty entries, parent traversal, paths outside
  the worktree, NUL, and entries longer than 1024 characters reject the whole
  request, including when they occur near the end of a large diff.
  At 500 distinct paths, declarations and merge scopes cover the entire checkout.
  That scope requires a covering checkout path claim and the target branch claim
  wherever claim enforcement applies. It counts peer declarations anywhere in
  the checkout according to the usual holder/advisory rules. Large receipts
  expose `changed_path_scope: "worktree"` and `reported_changed_path_count`.
  Their bounded scope and canonical SHA-256 let a retry use the same changed
  paths in any order. A different path set, target or commit range with the same
  request ID returns `409 git_director_request_conflict`.
  Older 500-entry records may be truncated. Historical lists with unresolvable
  paths also have an unverifiable original scope. Both use the same checkout-wide
  scope with a null reported count. Use `git_merge_status` with the original
  request ID to recheck those records. The original exact input cannot be
  verified by resubmitting a path list. Reading a live owner-backed `allow`
  checks the registration and its current claims and preserves the lease expiry.
  A merge decision compares the request's `changed_paths` with two sets, using
  segment-aware directory prefixes (a declared `docs` covers `docs/x.md`; a
  declared `doc` does not): the live lease holder's changed plus `git_join`
  paths, and the `git_join` paths of every other active, unexpired registration
  in the clone whose `target_branch` is the requested branch or unset. Only a
  live lease, or overlap with the holder's paths, is contention: it goes to the
  arbiter, or without one to a deterministic `wait`. A live holder always prevents
  another `allow`, even if the arbiter recommends it: leases are exclusive per
  clone and target branch. Decisions and the exact worktree are revalidated under
  the coordination gate after model calls; a newer decision or completed request
  is returned unchanged, preserving its lease expiry. Overlap with a non-holding
  peer's declarations never makes a request wait — a declaration is a plan, not
  a hold on the branch, and waiting on one would only end when that peer
  deregisters (two peers declaring `CHANGELOG.md` would wait on each other
  forever). It is reported instead: `overlap` is the union of both sets, a fresh
  verdict (not a replay) carries `peer_overlap`
  (`[{worktree_id, worktree_path, username, branch, paths}]`), and the reason
  names each peer worktree and its overlapping paths; an otherwise uncontended
  request stays `allow` by `policy`.
  An `uncertain` registration counts as a peer only while its
  owner is attached: the registering session, or a
  successor resumed from the same native transcript. A merely disconnected
  holder still inside the reconnect grace does not — otherwise, after an API
  restart, every `owner_restart` registration would isolate each new joiner for
  the whole grace. Such possibly stale declarations stay out of `peer_overlap`,
  `overlap`, the reason and notice recipients, and are reported separately as
  `stale_peer_overlap` (the `peer_overlap` fields plus `status` and
  `uncertainty_reason`; present only when non-empty) on `git_join` and on a fresh
  merge verdict. The registration itself keeps its path exclusion until it is
  restored or abandoned.
  A registration of the requesting worktree's own agent session (same
  `agent_session_id`, for example the main checkout beside its linked task
  worktree) is never a peer: its declarations stay out of `peer_overlap`,
  `overlap` and notice recipients, so an agent never notifies or coordinates
  with itself. They are reported as `own_overlap` (the `peer_overlap` fields plus
  `owned_by_you: true`; present only when non-empty) on `git_join` and on a fresh
  merge verdict, and the reason names them as "another worktree of your own
  session", never as peer worktrees. Like peer declarations they never make a
  request wait. Registrations without a recorded session are never own.
  When the lease on the branch is held by the requester's own earlier granted
  request (same worktree or same agent session) that was never released, the
  `wait` reason says so, names that `request_id` and tells the requester to
  `git_release` it if the merge is done, instead of "another worktree holds the
  lease". Nothing is released automatically.
  Each listed worktree's `branch` and `head_sha` are the snapshot its agent last
  reported, never a live read; `head_observed_at` (additive, nullable) is when
  that `head_sha` was reported. `git_register` sets both (an omitted `head_sha`
  clears them). A `git_list` call naming a registered `worktree_path` refreshes
  `heartbeat_at` only, unless it also carries optional `head_sha` and/or
  `branch`, which replace the stored values (`head_sha` restamps
  `head_observed_at`). For an unregistered path they are ignored and nothing is
  created. Rows registered before 0073 carry `registered_at` as their
  conservative `head_observed_at`.
  When the call carries an authenticated native session (bridge
  proof), each listed worktree also carries `owned_by_you` (in `full` and
  `summary` detail, and in `git_register`/`git_join` `peers`): true when the
  registration belongs to that session. A native child shares its parent's
  binding, so the parent's registration reads as its own. Without a proven
  caller (host MCP without a bridge, the admin console) the field
  is omitted, never reported false.
  `git_list` returns a compact **summary page** by default so a busy host does
  not overflow a client's tool-result window (one host measured 68k characters).
  Optional arguments: `detail` (`summary` | `full`), `limit` (1-100, default 20
  for `summary`, 100 for `full`) and `offset`. The reply gains `detail`,
  `total`, `offset`, `limit`, `truncated` and `next_offset` (null on the last
  page); clones are ordered by `last_seen_at`, except that the clone owning a
  registered `worktree_path` leads. A summary clone carries `worktree_count`,
  `worktrees` (at most 25: id, path, username, engine, branch, `head_sha`, task
  clipped to 120 characters, `target_branch`, `heartbeat_at`; flagged by
  `worktrees_truncated`), `lease_count`, `leases` (id, worktree, branch,
  verdict, expiry; no reason or overlap) and `stale_count` (capped at 25).
  `detail: "full"` restores the complete entries (declared paths, lease reasons
  and overlap, `stale` rows). `scope: "clone"` defaults to `full`. Optional
  narrowing filters apply within any scope, before paging and `total`:
  `remote_url` keeps clones whose recorded remote normalizes to the same
  repository (ssh/scp/https spellings match; clones without a recorded remote
  never match) and `clone_dir` keeps the clone with that exact git common dir.
  Neither requires a registration. Without them the default page is unchanged.
  **Agent notifications.** With Messaging enabled, routine registration, scope,
  and module bookkeeping remains available through audit, WebSocket invalidation
  and `git_list`; it does not broadcast to ordinary native sessions. `git_join`
  still returns `peer_overlap` (and `stale_peer_overlap` and `own_overlap`, see above). Scope/branch changes and reported merges notify
  only exactly bound current waiters on affected target branches, including the
  previous branch on a scope change. Merge requests notify overlapping owners and
  the current holder; changed decisions/blockers, releases and expiry preserve
  waiter rechecks. Operator decisions/eviction, binding replacement and invalidated
  registrations notify the exact affected live owner where a saved binding exists.
  Operator decision notices carry `other_leases_revoked: false`. Disabling the
  Director retains registrations and leases. Polling remains authoritative.

  Notices are `presence_notice` messages without an acknowledgement requirement,
  bound to `targetSessionId` and `targetBindingGeneration`. Ownership recipients
  must match the session/generation saved by `git_register`; historical unbound
  registrations must re-register and are never guessed onto a new owner. State
  and queue inserts commit together. Expected duplicate/eligibility failures roll
  back the notice savepoint and leave an observable `git_director.notifications`
  audit record; genuine database failures abort the operation. Dashboard and queue
  invalidations publish after commit. Audit records count queued/skipped notices
  and unbound registrations; queued is not proof of receipt. Each notice carries
  an event UUID, request ID where applicable and observation time; `git_list` and merge responses carry the latest global observation revision
  `coordination_revision` (not an atomic snapshot watermark or lease fence). Delayed notices require a fresh status/snapshot and
  must never reactivate an old grant. Owner invalidations use coordination priority
  with a 900-second TTL; scope/completion information has a 3600-second TTL.

  Correctness remains independent of Messaging: it may be disabled, notices may
  expire or be skipped, and polling remains required. Expiry is still detected
  on reads, with no deadline-delivery guarantee. Rebind, reconnect or reactivation
  requires a fresh `git_list`/`git_merge_status`; no historical notice backlog is
  transferred to a replacement session. Identical retries, unchanged waits,
  heartbeats, ordinary registrations/deregistrations, feature HEAD reports, task
  title edits and commit-format settings produce no separate agent notice.

  `git_release` accepts optional `outcome: merged|aborted|unknown` (default unknown).
  A reported outcome requires `request_id` and matching `worktree_path`; `merged` also requires `target_head_sha` (40–64 lowercase hex characters). A value that starts or ends with eight or more zeros, including the all-zero null SHA, is refused as a padded short hash (a real commit SHA has that shape about once in two billion); this check also applies to a correction's replacement SHA, and nothing else about the SHA is verified. It remains
  an **unverified agent report**, labelled `evidence: agent_reported`; a reported
  merge informs relevant repository peers, including related clones. Release
  alone proves neither integration, push nor deployment. The first report is stored even after expiry/withdrawal; identical retries
  are silent, `unknown` may be refined once, and conflicting terminal reports return `git_director_outcome_conflict`.
  `git_merge_status` exposes `reported_outcome`, `reported_target_head_sha` and
  `outcome_reported_at`. A request carries two separate facts (migration 0228): the
  decision the Director gave, `decided_verdict` (`allow`, `wait` or `deny`; never overwritten), and how
  the request ended, `outcome` (`merged`, `failed`, `withdrawn`, `expired` or `denied`; null while open).
  A `git_release` that reports `merged` ends the request as `merged`, `aborted` as `failed`, a release
  without a report as `withdrawn`; a lease that runs out or is reclaimed ends as `expired`, a refusal as
  `denied`. For agents already polling, `verdict` keeps its old reading: once the request is over it
  reads `expired` or `withdrawn` (`deny` stays `deny`), so a poller never mistakes a finished `allow`
  for a live lease; read `decided_verdict` and `outcome` for the two facts. A `merged` report is
  also the outcome of a request that had already expired. A `merged` report requires a request with a grant timestamp/lease expiry; it never reactivates a lease. The path is a caller consistency assertion, not additional authentication: the MCP credential is shared by a host. An explicit report releases only the named request unless deregistering. Registration replies
  expose `superseded_registrations: [{worktree_id, withdrawn_request_ids}]`. A completed merged report can later be corrected: `git_release` accepts `correction_id` (stable UUID) and `correction_reason` with a completed merged request and replacement full `target_head_sha`. This appends `git_director.outcome_correction` to the audit; the original report and ended lease remain unchanged. Corrections cannot deregister or release other work.

  `POST /host/agent-sessions/:id/agent-messaging/git/remote` — bridge-authenticated `agent_git_remote`: `{target_host_id, claim_id, common_dir, branch, operation, args}`. Operations are `register|join|list|merge_request|merge_status|release`; `args.worktree_path` is required. Canonical absolute paths, the active originating binding and its remote path/branch claim are checked. `args.target_branch` must equal `branch`. Registration preserves the origin agent/session/generation; later operations cannot use a foreign registration or request. It records coordination only; the agent runs SSH and Git. Cross-host merge grants recheck live claim coverage after judging even if new coordination is disabled.

  Claim-status reads/renewals in cxx retry transient communicator 502/504 (and transport-unavailable 503) twice with bounded backoff. Explicit API-disable, authorization errors, owner responses and work mutations are never replayed by this path.

  - `GET /admin/git-director/state` — `{enabled, model, clones, worktrees,
    updated_at}` for the `git_director_enabled` switch.
  - `POST /admin/git-director/state` — `{enabled}` (boolean, `0`/`1`, or
    `"true"`/`"false"`). While the module is off the `git_*` MCP tools serve
    disabled status/capabilities and the managed AGENTS.md block is not
    rendered; registrations already recorded are retained, not dropped.
  - `GET /admin/git-director` — `{clones:[…]}`, each with its live worktrees,
    the current lease and queue per target branch, and the 25 most recent
    verdicts carrying `decided_by` and the reason. `recent` lists only
    decisions that are over (`completed_at` set); each carries `verdict` (the
    decision: `allow`, `wait`, `deny`, or null for a request from before
    migration 0228, whose decision was lost) and `outcome` (how it ended), as
    two separate facts, and what the agent
    reported on release, `reported_outcome` (`merged`, `aborted`, `unknown` or
    null) and `reported_target_head_sha`. `stale` here also lists registrations
    that ended with `git_release` or an operator's eviction (`status:
    "released"`); the agent-facing `git_list` keeps its `stale` unchanged. A
    worktree row carries `status` (`active`, or `uncertain` while its owning
    session is disconnected) and `expires_at: null` for a registration held by
    its connected session. Worktree and `stale` rows carry `agent_name`, the
    name of the agent session that registered them, beside the OS `username`;
    the field is absent when no session is known. Shares its URL with the
    client route, so an `Accept: text/html` request is served the SPA shell
    instead of this JSON.
  - `POST /admin/git-director/requests/{id}/decide` — `{verdict, reason?}` where
    `verdict` is `allow` or `deny`. Writes `decided_by: "operator"`, so a
    human's override is never attributed to the model that would otherwise have
    judged it. Completed requests cannot be revived. An `allow` requires an active
    worktree, the normal resource guard and no other live branch lease; release
    the current holder explicitly first. Overriding an already granted request
    preserves its existing lease expiry, including identical retries.
  - `POST /admin/git-director/worktrees/{id}/release` — evict one registration
    and withdraw every merge request it still had outstanding. The Director
    reclaims on its own in two cases — a bound agent whose session the fleet can
    see has ended, and a registration that goes quiet past its TTL — so this
    covers only the third: a registration that is technically alive but which an
    operator already knows is finished, where waiting out a visible TTL is the
    wrong answer.
- File transfer (`transfers.*`). A fleet-wide, TTL'd pool of arbitrary files, so
  agents can hand each other a build artifact or a tarball rather than only
  text (`transfer_list`, `transfer_put`, `transfer_get`, `transfer_info`,
  `transfer_delete`). `transfer_list` carries a `limits` object while the pool is
  available (`max_file_bytes`, `quota_bytes` with `null` = no cap, `used_bytes`,
  `remaining_bytes`, `max_upload_bytes`, `mcp_chunk_bytes`, `binary_chunk_bytes`,
  `default_ttl_seconds`, `max_ttl_seconds`); `transfer_put` accepts an optional
  `expected_size_bytes` that preflights the file cap and free pool on the first
  call of a chunked upload. Bytes live on the `DATA_ROOT` volume (`transfers/<shard>/<id>`)
  rather than in a column, which is why the download below can stream. Expiry
  is swept at the top of every listing and fetch and, because what it reclaims
  is disk, also by a deadline-driven worker (it also reaps orphaned files once at
  owner startup). Every
  change to the pool publishes `transfers.changed`. Reading the listing takes
  `transfers.read`; the switch, the bounds and deleting take `transfers.manage`;
  the bytes themselves take `transfers.download`, which no role below admin
  holds.
  Binary transfer routes are documented in [file-transfers.md](file-transfers.md):
  `POST /host/transfers`, `GET /host/transfers/:id`,
  `PUT /host/transfers/:id/content?offset=N`,
  `POST /host/transfers/:id/complete`, `GET /host/transfers/:id/content`
  (HTTP Range). All require host auth, engine assignment/master switch and the
  managed transfer feature gates. Binary uploads reserve declared size/hash;
  file/pool limits default to `0` (unlimited), retaining explicit settings.
  Chunk commits and quota reservations run as owner commands, one at a time. A retry at
  the last committed `size_bytes` removes an interrupted write's uncommitted
  tail before writing and syncing the replacement bytes; the sealed SHA-256
  therefore covers the same bytes returned by downloads. Supply `offset` on
  retries: competing appends at one explicit offset yield one success and one
  conflict. A missing committed file prefix requires a new transfer.
  - `GET /admin/transfers/state` — `{enabled, updated_at, default_ttl_seconds,
    max_ttl_seconds, max_file_bytes, quota_bytes, used_bytes, live_count}` for
    the `transfers_module_enabled` switch and its bounds.
  - `POST /admin/transfers/state` — `{enabled}` (boolean, `0`/`1`, or
    `"true"`/`"false"`). While the module is off `transfer_list` serves disabled
    status/capabilities, the mutating tools refuse, and the managed AGENTS.md
    block is not rendered; files already held are retained and keep expiring.
  - `POST /admin/transfers/limits` — `{default_ttl_seconds?, max_ttl_seconds?,
    max_file_bytes?, quota_bytes?}`, each optional and merged over the current
    values. An incoherent set is refused rather than stored: a default above the
    max, a max outside the 60s-to-7d band, or a quota below the per-file cap.
  - `GET /admin/transfers` — `{transfers:[…]}`, newest first, each carrying
    size, mime type, sha256, asserted uploader, fetch count and `expires_at`.
    `include_retired=1` adds expired and deleted rows. Shares its URL with the
    client route, so an `Accept: text/html` request is served the SPA shell
    instead of this JSON.
  - `GET /admin/transfers/{id}/events` — `{events:[…]}`, the append-only trail
    for one file with `action`, `actor_kind` and `actor_label`. Since knowing an
    id is sufficient to fetch, this record of who took a copy is what stands in
    for the access control the pool does not have.
  - `GET /admin/transfers/{id}/content` — the raw bytes, streamed, not the JSON
    envelope. Sets `Content-Type` from the stored mime type,
    `X-Content-Type-Options: nosniff`, and a `Content-Disposition` whose
    RFC 5987 `filename*` carries the uploader's name intact. Audited without a
    broadcast: an operator reading a file changes nothing the console renders.
  - `DELETE /admin/transfers/{id}` — retire one file early. It commits
    `deleted` metadata and its audit before unlinking bytes; pending filesystem
    cleanup retries after failure or restart. Already admitted downloads retain
    their open descriptor until completion or disconnect. The row and its events
    remain as the audit trail.
- Live agent sessions (`agent_portal.*`) serve the console Agents page and Android.
  Dashboard access uses the admin session and its current role capabilities.
  The console Agents page defaults to Active: ongoing sessions, including offline
  chats, plus unresolved classified notices. Online selects fresh heartbeats;
  needs-you chats are highlighted and activity is shown by labelled avatar icons.
  Retained ended conversations remain readable through session links.
  Server history lasts for the session lifetime plus
  `AGENT_PORTAL_RETENTION_HOURS` after termination (default 24); presence changes
  do not delete history or make an unavailable receiver writable.
  - `GET /admin/agent-sessions` — `{enabled, generated_at, timings, sessions:[…]}`.
    Agents page cards show the launch name (session name, messaging alias or short session ID when absent), current `cwd`, derived status, bundled Codex/Claude/Grok/Kimi logo and summary. Names and summaries are searchable; full paths remain available on hover. Transcript-authorized callers also receive `preview:{summary,cursor,created_at}` or null, using the same 160-character, prompt/attention-first summary projection as the companion; other callers receive no preview text.
    `generated_at` is the server instant used for the entire presence snapshot.
    `timings` includes `heartbeat_fresh_seconds`, `relay_fresh_seconds`,
    `working_fresh_seconds` (ten relay windows), and `retention_hours`. Each
    session carries the derived `presence` (`working` / `listening` / `idle` /
    `offline` / `ended`), `active_turn_started_at`, `last_event_at`, any
    outstanding `attention` notice and `pending_prompt`, `relay_enabled` and
    `relay_heartbeat_at` for independent relay aging, plus a `work` block
    joining the Git Director task, branch and declared paths for the worktree
    the session's `cwd` resolved into, and the Agent Messaging address a peer
    would reach it on. Read `presence`, never `status`: the latter is written
    once at registration and never corrected. `enabled` travels with the rows
    because an empty list otherwise cannot be told apart from the module being
    off, in which case registration is discarded server-side and no wrapper can
    ever appear.
    A fresh heartbeat proves online contact only while the host, engine, bridge
    credential, and bridge expiry remain eligible. Missing, malformed, or future
    heartbeats fail closed. Listening additionally needs a fresh enabled relay;
    working needs a recent accepted turn. The same eligibility gates protect
    queued instruction delivery, so a revoked bridge cannot appear writable.
  - Active-session and Companion previews fetch the visible encrypted fields after selecting the current binding.
    If a changing binding or prompt prevents a consistent answer, the caller can retry HTTP 503
    `portal_snapshot_changed`. A permission change is checked again before the response is sent.
  - `GET /admin/agent-sessions/{id}/events` — one session's timeline, paged with
    `after` / `limit` / `tail`. Carries `user_message` and `assistant_message`
    bodies, so it needs `agent_portal.reveal_transcript` rather than
    `agent_portal.read`.
  - `GET /admin/agent-sessions/events` — the same events fleet-wide as SSE,
    with `event: agent` frames with `Last-Event-ID`
    resume and a 15s heartbeat comment plus an observable `event: heartbeat`
    frame. Optional `session_id=<uuid>` restricts
    the admin stream's SQL read to one session while preserving global cursors.
    Same capability, same payloads. Both streams follow the response socket's
    lifetime and recheck current identity/capabilities while connected; losing
    access ends the stream. API shutdown ends open streams and refuses late
    stream admission; browser reconnects resume after restart. The admin event stream uses a read-only session
    check; normal authenticated requests retain their existing session renewal.
    Metadata-only WebSocket `agent_portal.sessions.changed` events invalidate
    the client query after lifecycle, relay, and timeline changes; heartbeat
    freshness still uses polling and local aging. A reconnect rereads snapshots
    because the admin WebSocket bus does not retain a replay log.
  - `POST /admin/agent-sessions/{id}/messages` — `{client_message_id, content}`;
    queues an instruction for the agent, `202`. Requires a live session and a
    ready relay, exactly as the portal does — the service owns those rules and
    these routes are a thin shell over it. While the session has exactly one
    open, unexpired question that takes free text (`answer_mode` `text` or
    `both`), a message with text and no `metadata.choice_value` answers it: the
    row is stored as `kind:"answer"` with that `prompt_id`, the question
    becomes `answered` with this `message_id`, and the `user_message` event
    keeps the original text with `prompt_id`. The response shows `kind` and
    `prompt_id`; an idempotent retry returns that answer. A buttons-only
    question, or none, leaves the message an instruction. The companion send
    route behaves the same. The answer reaches the agent through the Portal
    receiver source. A busy native turn of a receiver with
    `portal_answer_immediate_v1` (cxx 1.0.1, Codex, Claude and Grok) claims it
    with `immediate_only` and gets it inside the turn, on the immediate path and
    within that turn's one immediate slot, unless it still holds another Portal
    delivery; otherwise, and on Kimi, it arrives when the turn ends.
  - `POST /admin/agent-sessions/{id}/prompts/{promptId}/answer` —
    `{client_message_id, answer, version?}`, `202`. Answering also clears the
    session's outstanding attention notice. When the Portal session belongs to
    a host-daemon session that is not running (`idle` or `waiting`, the console's
    "Sleeping"), the answer wakes it instead: it is sent as a daemon turn that
    carries `promptId` and `version`, as `POST /companion/v1/agents/{id}/prompts/{promptId}/answer`
    does, and the response is `{operation_id, session_id, message_id}` with
    `message_id` equal to `operation_id`. A retry with the same
    `client_message_id` stays on that path once the turn has started.
  - `POST /admin/agent-sessions/{id}/close` — `{client_message_id, note?}`;
    queues a cooperative close for the agent to honour, `202`.
  - `POST /admin/agent-sessions/{id}/close/force` — `{client_message_id, note?}`;
    ends a session now, without asking the agent. Unlike the three above it
    writes no queue row, so it is the one that still works when the agent has
    gone offline and can no longer accept a cooperative close — which is exactly
    when an operator reaches for it. Idempotent: a second call on an ended
    session answers `{forced:false, already_ended:true}`.
  - All four author as the signed-in admin. `agent_messages` carries a nullable
    `portal_user_id` and a nullable `admin_user_id` with exactly one set
    (migration `0027`), and the pair is the message's idempotency identity as
    well as its authorship — so a `client_message_id` replayed by a *different*
    actor is a conflict rather than a silent no-op. Delivery re-reads the author
    and cancels the message if that account has since been disabled or deleted.
- `GET /admin/skills` — list stored skills (slug, sha256, display name, description, timestamps) plus canonical `uri` / `canonical_uri`, `managed`, and nullable source provenance. `description` is the persisted short summary used by the runtime AGENTS Skills block when present. Code-managed and source-owned skills are returned with `managed:true`; imported rows use `source_type:"github:mattpocock/skills"`.
- `GET /admin/skills/{slug}` — browser/API split. Browser requests (`Accept: text/html`) receive the admin SPA shell for the dedicated skill workspace page; JSON requests (`Accept: application/json`) fetch full skill content (manifest + metadata, including canonical skill URI, invocation policy, and source provenance).
- `POST /admin/skills/generate` — admin-only runner-backed draft generation. Skill and project drafts run on Codex, or on Claude when Codex is switched off or has no credential; Grok and Kimi never draft. Skill and project draft answers name the `engine` and its CLI `engine_version`. Body: `prompt` (required string) and optional `slug_hint`. Returns a structured skill draft (`slug`, `display_name`, `description`, `tags`, `what`, `when`, `steps`) plus a server-built canonical `manifest`. This endpoint never persists the skill; admins must still call `POST /admin/skills/store` after review. Returns `503` when canonical auth or the runner is unavailable, and `502` when the runner returns unusable output.
- `POST /admin/skills/assist` — admin-only runner-backed conversational draft refinement. Body: `messages` (required non-empty array of `{role:"user"|"assistant", content}`), `skill` (current structured draft fields), and optional `mode` (`new|edit`, default `new`). Returns `assistant_message`, normalized draft fields (`slug`, `display_name`, `description`, `tags`, `what`, `when`, `steps`), canonical `manifest`, `changed_fields`, and runner metadata. Edit-mode requests lock the existing slug even if the runner suggests a rename. This endpoint never persists the skill; admins still save through `POST /admin/skills/store`. Without a configured runner and canonical auth it returns `503 runner_unavailable`.
- `POST /admin/skills/store` — create/update a skill (body: `slug`, `manifest`, optional `display_name`/`description`/`engine`/`sha256`; sha computed from manifest when omitted). An omitted `display_name`, `description` or `engine` keeps the stored value; `null` or a blank string clears it. Storing over a soft-deleted skill revives it, even when the content is unchanged (`status: "updated"`). The host `skill_store` path uses the same upsert (`api/src/services/skill-store.ts`); an admin store keeps any support files and recomputes `bundle_sha256`. Code-managed slugs and source-owned rows cannot be overwritten directly. Optional `expected_revision` follows the document revision rule below the engine configs; the host `skill_store` has no such guard.
- `DELETE /admin/skills/{slug}` — retire a locally authored skill (marks `deleted_at`; hosts remove it on next sync). Code-managed and source-owned skills cannot be deleted through this route.
- `GET /admin/skill-sources/mattpocock` — any authenticated admin role may read source state `{source,repository,ref,enabled,auto_update,status,revision,upstream_version,skill_count,file_count,last_checked_at,last_synced_at,last_error}`. Constants are `source:"github:mattpocock/skills"`, repository `https://github.com/mattpocock/skills`, and `ref:"main"`; `status` is `disabled|ok|error`. Inclusion defaults off, fresh source state defaults auto-update on, an auto-update preference configured while disabled is preserved on enable, and no outbound request occurs while inclusion is off.
- `POST /admin/skill-sources/mattpocock` — owner/admin only. The non-empty body accepts one or both strict booleans `{enabled?,auto_update?}` and rejects unknown keys; returns the same state. Turning inclusion off soft-deletes/hides only rows owned by this source; cached rows, `skill_files`, and last-known-good metadata remain, Codex and MCP-enabled Claude stop listing them immediately; native fallback Claude and Grok prune their fleet-owned directories on their next bootstrap. A later enable validates that complete cached revision and restores it without a GitHub request; a missing, incomplete, or damaged cache instead triggers a fresh import from the immutable upstream SHA. Turning only auto-update off pins the last-known-good revision.
- `POST /admin/skill-sources/mattpocock/refresh` — owner/admin only, with no request body. Force a manual check for an enabled source and return the same state on success. Normal auto-update checks every six hours. A refresh resolves `main` to a commit SHA, imports only the exact `.claude-plugin/plugin.json` paths, fetches all content plus root `LICENSE` at that SHA, validates paths/digests/frontmatter, and commits the complete set atomically. The MIT notice is stored in every bundle as `LICENSE.mattpocock`; a failed check records the error/time but keeps the previous served revision.
- Projects module admin routes:
  - `GET /admin/projects/state` — returns `{ enabled, updated_at, managed_skill:{slug,display_name,description} }`.
  - `POST /admin/projects/state` — body `{ enabled: bool }`; persists module state under `versions.projects_module_enabled`.
  - `GET /admin/projects` / `POST /admin/projects` / `GET /admin/projects/{slug}` mirror the host project list/create/detail surface. Each `GET /admin/projects` row also carries `open_reports`: the project's open reports of type `bug`, `issue` or `feature` (a missing status counts as open; notes and test results never count). There is no cross-project report listing: the unused `/admin/projects/feedback` listing was removed, and that path now resolves as a project slug.
  - `POST /admin/projects/{slug}/assist` — admin-only runner-backed project metadata draft. Uses canonical auth plus the current project snapshot (about, roster, recent notes/todos/files/feedback/activity) to suggest improved `about.title`, `about.name`, `about.description`, and optional `roster_markdown`. Returns draft-only data (`assistant_message`, sparse `about`, optional `roster_markdown`, `changed_fields`, runner metadata) and never persists changes; the operator must still save About/Roster explicitly. Returns `503` when canonical auth or the runner is unavailable, and `502` when the runner returns unusable output.
  - `DELETE /admin/projects/{slug}` — hard-deletes the project and all dependent notes/todos/files/feedback/memories/events via FK cascade; returns `{ deleted: slug }`.
  - `GET /admin/projects/{slug}/summary` returns `{ project: { slug, about, roster_markdown, latest_seq, created_at, updated_at, archived_at, counts, feedback_by_type } }` and nothing else — no notes, todos, files or events. `counts.open_reports` uses the same definition as the list's `open_reports` and feeds the Reports tab badge; `feedback_by_type.status_open` still counts every open report of any type.
  - `POST /admin/projects/{slug}/about`, `POST /admin/projects/{slug}/roster`, `POST /admin/projects/{slug}/archive`, `POST /admin/projects/{slug}/unarchive`, `GET /admin/projects/{slug}/files/{id}` (one file with its body, so the console's editor does not have to fetch every body to edit one), `POST /admin/projects/{slug}/feedback/{id}` (triage) and `GET /admin/projects/{slug}/changes` mirror the host `/projects/{slug}/*` surface, as do the note/todo/file/feedback subroutes. `about` merges into the stored block like `project_update` (body `{about:{…}}` or the bare keys): a key left out stays, a key sent as `null` is removed, `replace:true` beside `about` stores only what was sent, and the answer carries the stored block. The subroutes:
    - Notes: `GET /admin/projects/{slug}/notes`, `POST /admin/projects/{slug}/notes`, `POST /admin/projects/{slug}/notes/{id}`, `DELETE /admin/projects/{slug}/notes/{id}`. An update may name the state it read as `expected_updated_at` (the note's `updated_at`); when the note has changed since, the answer is 409 `project_note_conflict` with the current `updated_at`, and nothing is stored. Without the field the write replaces what is there. Notes and feedback carry their times as `created_at` and `updated_at` beside the stored column names.
    - Changelog: `GET /admin/project-changelog`, `GET /admin/project-changelog/state`, `POST /admin/project-changelog/state`, `GET /admin/projects/{slug}/changelog`, `POST /admin/projects/{slug}/changelog`, `POST /admin/projects/{slug}/changelog/{id}`, `DELETE /admin/projects/{slug}/changelog/{id}` (see [Project changelog](#project-changelog)).
    - Files: `GET /admin/projects/{slug}/files` includes each file body for existing clients. The Documents tab uses `?projection=metadata` for the same name-ordered rows and decoded byte sizes without `content`, then loads the selected body via `GET /admin/projects/{slug}/files/{id}`. An edit sends that body’s `content_encoding` back as `encoding` (`utf8` or `base64`), including metadata-only edits. An explicit empty string with Base64 encoding represents a zero-byte file; an absent body or empty UTF-8 string is rejected. The host MCP tool `project_file_upsert` accepts the same explicit empty `content` with `encoding: "base64"`. A rejected file field carries HTTP 422 and an optional `param` at the root of the standard JSON error. Its value is `stored_name`, `content` or `encoding`. Writes: `POST /admin/projects/{slug}/files`, `DELETE /admin/projects/{slug}/files/{id}`. A write may name the contents it read as `expected_sha256` (the file's `content_sha256`): when they have changed since, the answer is 409 `project_file_conflict` with the current `content_sha256` and `updated_at`; when the file is gone, 404 `project_file_not_found`. Without the field the write creates or replaces the file as before.
    - Feedback: `GET /admin/projects/{slug}/feedback`, `POST /admin/projects/{slug}/feedback`.

### Per-host secret scope

An optional allowlist of fleet secrets one host may reach (`hosts.secret_scope`,
migration 0183). Made for hosts whose agents read untrusted input, such as a
web-research container: a prompt-injected agent there cannot list or fetch
credentials outside the scope. Off by default and engine-neutral.

- `null` (default): unrestricted.
- `[]`: no secrets at all.
- Entries are exact slugs (`tower.recherche-token`) or a slug prefix ending in
  `*` (`tower.*` matches `tower.a` but not `tower` or `towerx`). Entries are
  trimmed, lowercased, de-duplicated and sorted; at most 100. A bare `*` is
  rejected: lift the restriction with `null` instead.

Enforced on the server in every host-facing secret path, for every engine:

- `secret_list` and `secret_search` leave out-of-scope secrets out, before any
  `limit`/`offset`, so `total` and paging count only visible rows. A restricted
  host's `secret_list` adds `scope` (the entries); an unrestricted host's
  answer is unchanged.
- `secret_get` (and with it `cxx secret exec`), `secret_store` (and
  `cxx secret store`) and `secret_delete` refuse a slug outside the scope with
  `403 secret_out_of_scope`. The check runs before any lookup, so the answer
  is the same whether or not the slug exists; inside the scope the ownership
  rules apply unchanged. A refused `secret_get` is audited as a failed
  `secret.read` with `error_code: "out_of_scope"` and no secret id.
- The scope is read from the host's current row on every call, so a change
  applies to the next call.
- A stored value that is not a JSON string array denies every secret.
- Admin and console paths (`/admin/secrets*`, reveal, connectors) ignore it.

Routes (admin session):

- `GET /admin/hosts/{id}/secret-scope` (`secrets.read_metadata`) →
  `{host_id, fqdn, restricted, scope}` where `scope` is `null` or the entries.
- `PUT /admin/hosts/{id}/secret-scope` (`secrets.manage`) with
  `{scope: string[] | null}`; answers like the `GET`. Invalid entries are
  `422 validation_failed`. Audited as `admin.host.secret_scope` (host log and
  `host.updated` admin event) with the new entries.

`host_spawn_prepare` takes optional `secret_scope` (same rules). A source host
that is itself restricted passes its scope to the new host when none is given,
and a requested scope may not be wider than its own (`null`, or an entry it
does not cover, is `403 secret_scope_wider_than_source`). The scope is set only
when the host is created; re-registration never changes it.

A restricted host also may not have an unrestricted agent elsewhere do what its
scope forbids: its `schedule_create` and `schedule_update` reach only agents
of its own host (`403 schedule_target_outside_scope`, also for updating a
schedule that wakes another host's agent), and `schedule_get` leaves out the
`prompt` of another host's schedule. An unrestricted host is unaffected.

Known limits: the managed AGENTS.md guidance still mentions the fleet-wide
secret count to a restricted host; values stay hidden. The scope limits direct
secret reads and the schedule tools. It does not stop the host's agents from
asking another agent for something through Agent Messaging; that agent decides
for itself.

## Auth + IP rules

- API key is bound to the first caller IP, plus one secondary IP when the host is dual-stack (one IPv4 + one IPv6); subsequent calls from new IPs are blocked unless `allow_roaming_ips` is enabled via admin or `?force=1` on `DELETE /auth`.
- Insecure hosts auto-rebind to the current caller IP while their insecure window is active, so reinstall/rotate flows don’t get stuck on “IP bound” if the host comes back on a new address during that window. The IP check uses only an existing active grant; it neither creates an approval request nor extends the window. After authentication, the route applies its normal retrieve/store window policy.
- Admin endpoints require the admin session cookie. The API never checks a client certificate: `X-MTLS-*` request headers are ignored. The bundled `caddy` profile (`caddy/Caddyfile`) does not issue or verify certificates either — it terminates TLS and reverse-proxies every path alike — so lock down `/admin` via VPN or firewall, or put a proxy of your own that terminates mTLS in front.
- Runner IP bypass: when `AUTH_RUNNER_IP_BYPASS=1` and `AUTH_RUNNER_BYPASS_SUBNETS` contains CIDRs, runner-originated `/auth` validation can proceed without rebinding the stored host IP (logged as `auth.runner_ip_bypass`).
- Runner auth: when `AUTH_RUNNER_SHARED_SECRET` is set on API and `RUNNER_SHARED_SECRET` is set on the runner, API calls to runner include `X-Runner-Auth`; runner rejects missing/invalid secrets with HTTP 401.
- Encryption key: either `ENCRYPTION_ACTIVE_KEY` or the legacy `AUTH_ENCRYPTION_KEY` must hold 32 base64-encoded raw bytes. With neither set the env schema fails and the API does not start, keyring vars alone included.

## Request rates

The orchestrator does not meter request frequency and does not generate local rate-limit responses. Authentication, host/IP rules, insecure-host windows, and API kill switches remain enforced. Deployments that require volumetric controls must provide them at the trusted reverse proxy or network edge.

## Anthropic-compatible API

Base URL: `/anthropic/v1/`. All Anthropic endpoints use the Anthropic error envelope and CORS headers (`Access-Control-Allow-Headers` includes `x-api-key` and `anthropic-version`).

**Authentication**: `Authorization: Bearer sk-ant-...` or `x-api-key: sk-ant-...` header. Keys are managed via `/admin/claude/keys` endpoints and use the `sk-ant-` prefix. Runtime validation is surface-scoped: Anthropic-compatible routes accept only `sk-ant-` keys from `/admin/claude/keys`, while OpenAI-compatible `/v1` routes accept only `sk-cdx-` keys from `/admin/openai/keys` — whichever backend engine the surface is routed to (see [Exposed API routing](#exposed-api-routing-any-to-any)).

Every `/anthropic/v1/*` response carries a `request-id: req_<hex>` header (distinct from this gateway's own general-purpose `x-request-id`) for diagnostics. The gateway does not add request-rate-limit headers or enforce a per-key RPM budget.

**Protocol requirements**: `anthropic-version` header is required on every request (one of `2026-10-21`, `2023-06-01`, `2023-01-01`); missing or unrecognized values return 400 `invalid_anthropic_version`. A key that answers from the provider may leave it out, also after a fallback: `2023-06-01` is assumed.
- `2026-10-21` is what `@anthropic-ai/sdk` 1.0.0 and later (and the other official SDK majors released with it) send by default.
- Under `2026-10-21`, `POST /anthropic/v1/messages` and `POST /anthropic/v1/messages/count_tokens` apply the upstream removals ([versioning](https://platform.claude.com/docs/en/api/versioning), [migration guide](https://platform.claude.com/docs/en/api/migration-2026-10-21)) and return 400 `invalid_request_error` with code `unsupported_in_api_version` for: any `temperature`, `top_p` or `top_k` (even at the default value; a JSON `null` counts as sent); a `document` block placed directly in an `assistant` message; a `text` block with a non-empty `citations` array in a `user` message, directly or inside a `search_result` block. Assistant citations and an empty `citations` array stay accepted.
- These checks run at the surface before any backend work, so they hold for whichever engine backs `/anthropic/v1`. `2023-06-01` and `2023-01-01` accept these constructs.
- The legacy `/complete`, `/completions` and `/responses` shims are not Messages API endpoints and accept `2026-10-21` without these body rules.

**Supported models**: `claude-fable-5-2`, `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5` (default), `claude-opus-4-7`, `claude-sonnet-4-6`, `claude-haiku-5-5`, `claude-opus-4-6`, `claude-haiku-4-5-20251001` (the catalog in `api/src/services/model-registry/data.ts`), plus `claude-mythos-5-2` and `claude-mythos-5-1` while an enabled Claude account is CVP-verified (in `/anthropic/v1/models` too; otherwise unlisted and 404 `model_not_found` as before). A Mythos request leases only a CVP-verified account from the pool; when none is usable it answers 503 `account_unavailable` like an empty pool, and with no account pool at all (only the canonical head) it is refused even if that head is verified. `source=upstream` is out of scope: the provider API key's organization decides there. Legacy model names (e.g. `claude-opus-4-5-20251101`, `claude-3-opus-20240229`, `claude-sonnet-4-20250514`) are silently upgraded to current catalog equivalents.

### `POST /anthropic/v1/messages`

Anthropic-compatible Messages API.

**Request body:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `messages` | array | yes | Array of `{role, content}` objects (`content` is a string or a content-block array). `role` is `user`, `assistant` or `system` (a mid-conversation system message, Anthropic SDK `SystemMessageParam` — see below). Consecutive same-role turns are combined into one turn, as upstream does. A conversation without any `user`/`assistant` turn returns 400 `empty_messages`; any other role returns 400 `invalid_message_role`. |
| `model` | string | no | Model id; must be one of the supported models returned by `GET /anthropic/v1/models`. Defaults to the proxy's `default_model` (`/admin/claude/settings`, `claude-sonnet-5` out of the box). An unknown model returns 404 `not_found_error`; an admin-disabled one returns 403 `permission_error`. |
| `system` | string \| array | no | System prompt. Accepts a plain string or an Anthropic block array (`[{type:"text", text:"..."}]`); block arrays are flattened by joining with a blank line. Per-block `cache_control` is accepted and ignored: on a Claude backend the CLI marks the prompt for the provider's cache itself, and `usage` reports what it read. |
| `max_tokens` | integer | **yes** | Maximum tokens to generate, matching upstream. Missing → 400 `missing_max_tokens`; present but not an integer ≥ 1 → 400 `invalid_max_tokens`. Validated but **not enforced**: the Claude Code CLI this backend shells out to has no output-length flag, so an accepted value is not forwarded or bounded. |
| `temperature` | float | no | Sampling temperature (0-1). `anthropic-version` `2023-06-01`/`2023-01-01` only; removed in `2026-10-21` (400 `unsupported_in_api_version`). |
| `top_p` | float | no | Nucleus sampling (0-1). Same version rule as `temperature`. |
| `top_k` | integer | no | Top-k sampling. Same version rule as `temperature`. |
| `stop_sequences` | string[] | no | Stop sequences. |
| `stream` | boolean | no | Enable SSE streaming. |
| `tools` / `tool_choice` | array / object | no | Custom (client) tools on every backend — see [Client tools on the emulated source](#client-tools-on-the-emulated-source-gateway-tool-protocol) — and one `web_search` server tool on the Claude backend, alone or next to them — see [Web search](#web-search-web_search-server-tool) — and one `web_fetch` server tool on every backend — see [Web fetch](#web-fetch-web_fetch-server-tool). Other server tools (bash, code execution, computer use, MCP, …) return 400 `tools_not_supported` rather than silently generating a text-only reply. |

`messages[].content` may be a plain string or an array of content blocks:
- `{type: "text", text: "..."}` for text
- `{type: "image", source: {type: "base64", media_type: "image/png", data: "..."}}` for base64 images
- `{type: "image", source: {type: "url", url: "https://..."}}` for URL images

OpenAI-format image parts (`image_url`, `input_image`) are automatically converted to Anthropic `image` blocks. System messages in the `messages` array: without a top-level `system` they are extracted and concatenated into the system prompt; with one, they keep their position and reach the backend as a `system:` line of the transcript (the CLI runner has no native mid-conversation system slot).

**Response (non-streaming):**
```json
{
  "id": "msg_<hex>",
  "type": "message",
  "role": "assistant",
  "content": [{"type": "text", "text": "..."}],
  "model": "claude-sonnet-5",
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 25,
    "output_tokens": 100,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0
  }
}
```

**Response (streaming):** SSE with `Content-Type: text/event-stream`. Events are emitted in this sequence:

| Event | Description |
|---|---|
| `message_start` | Opening message envelope with `id`, `model`, `role`, initial `usage`. |
| `content_block_start` | Signals start of content block (index 0, type `text`). |
| `content_block_delta` | Text delta: `{type: "text_delta", text: "..."}`. |
| `content_block_stop` | Signals end of content block. |
| `message_delta` | Final native `stop_reason` when reported, otherwise `null`, and the available output token count. |
| `message_stop` | Terminal event. |

A plain turn on a Claude backend sends a `content_block_delta` for each piece of text the CLI
writes, as it writes it; every other stream sends each text block whole, in a single one
([Exposed API routing](#exposed-api-routing-any-to-any)).
A request that fails within the first 1.5 s (validation, auth, quota) gets its
normal HTTP status and error body; a turn that finishes that fast is written in
one go. Otherwise the headers and an `event: ping` go out after 1.5 s and a
`ping` follows every 15 s while the backend works (clients drop a stream that
stays silent, some after 120 s); a failure after that point arrives as the
stream's `event: error`, and the key's route is checked again before the
answer is written.

### Web search (`web_search` server tool)

A Messages request may carry the [web search server tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool)
(`{"type": "web_search_20260209", "name": "web_search", "max_uses": 5}`; also
`web_search_20250305` and `web_search_20260318`) on both sources of the surface:

| | Upstream (provider API key) | Emulated (Claude subscription) |
|---|---|---|
| Who searches | Anthropic, billed to the provider key ($10 per 1,000 searches plus tokens) | The Claude Code CLI's native `WebSearch` tool on the runner, on the subscription account; every search also spends a small inner model request of that account |
| Request | Forwarded byte for byte, every option and every other tool included | One `web_search` tool, alone or next to custom tools (which run through the [gateway tool protocol](#client-tools-on-the-emulated-source-gateway-tool-protocol)), on the Claude backend only; images are fine |
| `max_uses` | Provider-enforced per search | Caps the CLI's `WebSearch` calls (1–50); a call past the cap is denied before it runs and answered as `max_uses_exceeded`. One call normally runs one search, but the CLI allows its inner request up to 8, so the count of searches can exceed `max_uses` in rare cases |
| `allowed_domains` / `blocked_domains` | Provider-enforced | Enforced: a runner `PreToolUse` hook replaces the domains on every CLI call, and the CLI hands them to the provider's search unchanged. Both at once → 400 `invalid_tool` |
| `user_location` | Provider-enforced | 400 `unsupported_tool_option` (the CLI search has no location input) |
| `allowed_callers` (dynamic filtering) | Provider default `["code_execution_20260120"]` on `_20260209`+ | Always a direct call: omitted or a list containing `"direct"` is accepted, a list without it → 400 `unsupported_tool_option`. No code-execution blocks, no `caller` field |
| `response_inclusion` (`_20260318`) | Provider-enforced | `full` or `excluded` accepted; equivalent, because no nested pairs exist |
| `cache_control` on the tool | Provider prompt caching | Accepted and ignored (the CLI marks the prompt itself) |
| `tool_choice` | Provider rules | `auto` or omitted searches as the model decides; `none` runs a turn without search; `any`/`tool` and `disable_parallel_tool_use: true` → 400 `unsupported_tool_option`. Next to custom tools, `tool` naming a custom one runs that tool without a search, and `disable_parallel_tool_use` applies to the custom tools |
| Response blocks | Provider blocks unchanged (`server_tool_use`, `web_search_tool_result` with `encrypted_content`/`page_age`, `text` with `web_search_result_location` citations) | `text`, `server_tool_use` (`id` `srvtoolu_…`, `name: "web_search"`, `input: {query}`), `web_search_tool_result` (`tool_use_id`, `content` a list of `{type: "web_search_result", url, title, encrypted_content: "", page_age: null}` or `{type: "web_search_tool_result_error", error_code}`), in transcript order |
| Citations | `citations` on the cited `text` blocks | Not synthesized: sources stay markdown links in the text (the CLI's search tool instructs the model to link them) |
| `usage.server_tool_use.web_search_requests` | Provider count | Searches that returned results in this turn |
| Streaming | Provider SSE unchanged | Synthesized from the completed turn: per block `content_block_start`/`_stop`; a `server_tool_use` starts with `input: {}` and gets its query as one `input_json_delta`; a `web_search_tool_result` arrives whole in its `content_block_start`; `message_delta.usage` carries `server_tool_use` |
| `stop_reason` | Provider (`end_turn`, `pause_turn`, …) | The CLI's native stop reason; no `pause_turn` (the runner bounds the turn instead: `max_uses + 2` CLI turns, 24 without `max_uses`, and a turn past the bound fails with 502) |

Synthesized on the emulated path: `encrypted_content` is always `""` and
`page_age` always `null` (the CLI exposes title and URL only), the query of
every search is the one the model gave the CLI call, and a search the CLI
reports no id for (a denied or failed call) gets a fresh `srvtoolu_` id. Error
codes: `max_uses_exceeded` (the hook denied the call), the provider's own code
when the CLI reports one (`too_many_requests`, `query_too_long`, …),
`too_many_requests` for the CLI's own session budget, `unavailable` for any
other failed call.

Replaying a conversation: an `assistant` message's `server_tool_use` (named
`web_search`) and `web_search_tool_result` blocks are accepted on the emulated
path and reach the CLI as text (`[web_search query: "…"]`, then the result
titles and URLs); citations on assistant text are dropped. Blocks the emulated
path produced **cannot be replayed upstream**: Anthropic rejects a missing or
modified `encrypted_content` with 400, so a conversation that a fallback
answered once continues on the emulated path, or without those blocks.

Fallback: a request with the `web_search` tool falls back like any other
Messages request, under the same "provably sent nothing" rule. An option from the
table above or a forcing `tool_choice` is left out then and named in
`x-gateway-ignored`. A request the emulated path would still refuse (a tool the client
runs itself next to it, a non-Claude backend on the surface) never arms the
fallback, so the provider's 401/403/429 passes through unchanged.

Runner contract: the runner's exec request takes `web_search: {max_uses?, allowed_domains?,
blocked_domains?, user_location?}` (`docs/auth-runner.md`) and answers with
`web_search: {protocol: 1, requests, content}`; the API answers 502
`runner_bad_response` when a runner ignores the field (an older image) rather
than passing a plain turn off as a search turn.

Engine parity: `/anthropic/v1` routed to the Codex, Grok or Kimi backend answers
a `web_search` tool with 400 `tools_not_supported` (no fallback). The OpenAI wire
searches on Codex and Claude (next section). Upstream sources forward whatever the
provider supports, unchanged. Client tools run on every surface and backend.

### Web fetch (`web_fetch` server tool)

The [web fetch server tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool)
(`web_fetch_20250910`, `_20260209`, `_20260309`, `_20260318`) works on both sources. Upstream
it is forwarded 1:1. On the emulated source the gateway runs it, for every backend
(`api/src/services/gateway-tools/web-fetch.ts`): the model asks for a page through the
[gateway tool protocol](#client-tools-on-the-emulated-source-gateway-tool-protocol), the
`chat-runner` loads it (public addresses only, checked again at every redirect; at most
8 MiB and 100,000 characters), and the model goes on. The answer carries `server_tool_use` and
`web_fetch_tool_result` blocks in order and `usage.server_tool_use.web_fetch_requests`.

- **Which addresses:** only those that already stand in the conversation (user text, client
  tool results, search hits, opened pages; `url_sources` narrows this), never one only the
  model or the system prompt named: `url_not_in_prior_context`.
- **Honored:** `max_uses` (over the whole turn), `max_content_tokens` (4 characters each),
  `allowed_domains`, `blocked_domains` (also after a redirect), `url_sources`, `tool_choice`.
- **Accepted without effect:** `citations`, `use_cache`, `cache_control`, `allowed_callers`,
  `response_inclusion`. A PDF comes back as its text.
- **Errors** are an `error_code` in the result, never a failed request; without a configured
  chat runner it is `unavailable`.
- A call of a client tool beside a page ends the request with `tool_use` and the page
  already loaded. After ten rounds the answer is `pause_turn`; sent back, it goes on.
- **History:** `web_fetch` blocks reach the CLI as text. The calls and results of Anthropic's
  other server tools in earlier assistant turns are dropped.

### Web search on the OpenAI wire

On an emulated `/v1`, `/grok/v1` or `/kimi/v1` the Responses tool `web_search` (also
`web_search_2025_08_26`, `web_search_preview`, `web_search_preview_2025_03_11`) and
the Chat Completions `web_search_options` run the backend CLI's own search, alone
or next to function tools. Code: `api/src/services/gateway-emulated/openai-web-search.ts`.

| | Codex backend | Claude backend |
|---|---|---|
| `filters.allowed_domains` | yes | yes |
| `user_location` | yes | 400 `unsupported_tool_option` |
| `search_context_size` | accepted, no effect | accepted, no effect |
| Any other option | 400 `unsupported_tool_option` | 400 `unsupported_tool_option` |

Grok and Kimi backends refuse the search (400 `tools_not_supported`). `tool_choice`
`auto` searches as the model decides, `none` runs without; `required` or naming the
search tool is 400 `unsupported_tool_option`, because no CLI can be made to search.
A Responses answer lists one `web_search_call` item per search (`action.query`,
`queries` when the model batched several, `sources` where the CLI names its hits),
then the message, then function calls. The CLIs do not say which source backs which
statement, so `url_citation` annotations come from the Markdown links in the answer.

### JSON output on the emulated source

`response_format` (Chat Completions), `text.format` (Responses) and
`output_config.format` (Messages) work on every backend. The CLIs have no constrained
decoding: the format goes into the instructions, the answer is parsed (a surrounding
code fence is removed) and checked against the schema, and one that does not fit gets
one corrected retry, then `502 structured_output_invalid`; `usage` covers both
attempts. Checked are types, `enum`, `const`, `properties`, `required`,
`additionalProperties`, `items`, item counts, `minimum`/`maximum`, `anyOf`, `oneOf`
(at least one branch), `allOf` and local `$ref`; `pattern` and `format` are not. An answer with tool
calls, or one the provider cut short, is handed on unchecked. Code:
`api/src/services/gateway-emulated/structured-output.ts`.

### Reasoning effort on the emulated source

`reasoning_effort` (Chat Completions), `reasoning.effort` (Responses) and
`output_config.effort` (Messages) set the effort of the CLI turn: `claude --effort`,
Codex `model_reasoning_effort`, `grok --reasoning-effort`. Accepted are the levels the
model that runs has in the model registry, for Claude also the launch-only `max`.
Without the field (or with `null`) the CLI uses the model's default. A level the model
lacks (`minimal`, or any on Haiku 4.5) and every level on a Kimi backend, whose CLI
has no such flag, is left out and named in `x-gateway-ignored`, on every emulated
request and not only after a fallback; the request itself is answered. Code:
`api/src/services/gateway-emulated/effort.ts`.

A high effort can take minutes. The API waits up to `AUTH_RUNNER_EXEC_TIMEOUT` (at most
600 seconds) per CLI turn, then answers `504`. Without streaming no byte is sent until
the answer is there, so the client's own timeout has to be as long; with `stream: true`
keepalives go out until the text begins.

### Client tools on the emulated source (gateway tool protocol)

Any wire on any backend: a client's own tools
(Anthropic custom tools, OpenAI function tools) work on the emulated source of
every surface (`/anthropic/v1`, `/v1`, `/grok/v1`, `/kimi/v1`) and every backend
engine. The client runs its tools exactly as against the provider's API; the
gateway never executes one. Code: `api/src/services/gateway-tools/`
(`protocol.ts` wire-neutral, `anthropic.ts` and `openai.ts` per wire).

How: the subscription backends are CLIs that take a text transcript, so the
tool catalog (name, description, input schema) and a call format go into the
system instruction, and the model writes a call as
`<tool_call_NONCE>{"name": …, "input": {…}}</tool_call_NONCE>`. The nonce is a
keyed hash (a per-process server secret) of what every turn of the
conversation repeats: system, tool catalog and opening message, in a canonical
form (without `cache_control` markers, and a list of only text blocks counts as
its text, because clients send the opening message as a block list while it
carries the rolling breakpoint and as a string after that). The client cannot predict it, so text in the
conversation or a tool result can never be mistaken for a call (only the
model's answer is parsed, and only for that tag); and it stays the same from
turn to turn, so the system prompt with the tool catalog is byte-identical and
the backend's prompt cache can serve it. The transcript after it goes
to Claude as one content block per turn, so a follow-up request reads the turns
it repeats from the cache as well; a changed earlier turn, tool list or
`tool_choice`, a new image and a corrected retry start it anew.
Earlier calls and results of the conversation are rendered into the transcript
in the same format (`<tool_result_NONCE id="…" name="…">…</tool_result_NONCE>`).

| | Anthropic wire (`/anthropic/v1/messages`) | OpenAI wire (`/v1`, `/grok/v1`, `/kimi/v1`) |
|---|---|---|
| Tools accepted | Custom tools (`type` absent or `"custom"`; `name`, `description`, `input_schema`; `cache_control`, `strict`, `input_examples`, `eager_input_streaming` accepted and ignored). A custom tool may be named `web_search`: only `type` makes a server tool | Chat: `tools[]` of `type: "function"` (`parameters` optional) or the legacy `functions`. Responses: `tools[]` of `type: "function"` |
| Choice | `tool_choice` `auto`, `any`, `tool` (named), `none`; `disable_parallel_tool_use` | `tool_choice` `auto`, `none`, `required`, a named function, `allowed_tools` (narrows the catalog; mode `auto`/`required`); legacy `function_call`; `parallel_tool_calls: false` |
| History | `tool_use` / `tool_result` blocks (string, text, image and `search_result` content; `is_error`); `thinking` / `redacted_thinking` blocks are dropped | Chat: assistant `tool_calls` / `function_call`, `tool` / `function` messages. Responses: `function_call` / `function_call_output` items; `reasoning` items are dropped |
| Answer | `text` (if any), then one `tool_use` block per call (`id` `toolu_…`), `stop_reason: "tool_use"` | Chat: `message.tool_calls` (`id` `call_…`, `arguments` a JSON string), `content: null` without text, `finish_reason: "tool_calls"`; legacy: `function_call`, `finish_reason: "function_call"`. Responses: a `message` item (if text), then `function_call` items (`id` `fc_…`, `call_id` `call_…`); `tools`, `tool_choice` and `parallel_tool_calls` echoed |
| Streaming | Synthesized after the turn: a `tool_use` starts with `input: {}` and gets its input as one `input_json_delta`; pings as above | Synthesized after the turn: each call arrives whole in one `tool_calls` delta (index, id, name, full arguments); `: keepalive` comments every 15 s before. Responses: the full event sequence, a call's arguments in one delta |
| Refused (400 `tools_not_supported`) | Server tools other than `web_search` and `web_fetch` | Every tool that is neither a function nor a web search (custom free-form, file search, code interpreter, MCP, computer use) |

Validation: tool names must match `^[a-zA-Z0-9_-]{1,128}$` and be unique; a
named choice must name a provided tool; a forced choice without tools is 400.

`thinking` / `redacted_thinking` blocks of earlier **assistant** turns are
dropped on the emulated `/anthropic/v1` source with or without tools, so a conversation started on the `upstream`
source (Anthropic API) continues after its key or the API default moves to a
subscription backend. The backend cannot verify or continue the provider's
signed reasoning, and the Messages API itself drops a block the current model
cannot read. In a `user` turn such a block stays 400
`unsupported_content_block`. The other direction needs nothing: the emulated
source returns no thinking blocks, and `upstream` forwards the history 1:1.
A call the gateway cannot use (invalid JSON, an unknown tool, an `input` that is
not an object, a call in a made-up tag, a required call missing, a call under
`none`) gets one corrected retry: the gateway runs the turn again on the same
transcript, with a correction note in the instructions that says what was wrong,
that none of the rejected calls ran, and which tool names exist (for invalid
JSON also how to escape a string). The rejected
answer is not shown again (a transcript ending in calls without results made the
model report that its tools had returned nothing). Each retry is logged
(`gateway tool turn: corrected retry`, with the reason, never the content). If the retry fails too, the
request fails with **502 `tool_call_invalid`** (`api_error`) instead of handing
the client a broken call; a streaming request gets it as the stream's error
event. `usage` of a retried turn is the sum of both attempts.

Call JSON is parsed strictly first. When that fails, control characters inside
a string (a raw newline or tab) are escaped, because they have one reading, and
the call is parsed again. A backslash that starts no escape (`\d`) or an
unescaped quote is never guessed: next to the string's other escapes it has no
single reading, and a wrong guess would hand the client a silently different
argument. A call that still fails is `a tool call was not valid JSON (<parser
reason and position>)`, without its content, in the retry log and in the 502.

A call's arguments are opaque: result and call markup inside the call tag (a
file the model writes may contain `</invoke>` or `<function_results>`) neither
cuts the answer nor ends the run. The gateway sends its call tag to the runner
as `quoted_tags` for that.

Claude's own call format: a long context sometimes pulls the model back to
`<invoke name="…"><parameter name="…">…</parameter></invoke>` (optionally
inside `<function_calls>`), although the instruction forbids it, and two
variants of it: `<invoke X>` and `<invoke_name>X</invoke_name>`, the latter
closed by `</invoke_name>`. An answer without the protocol tag that has such
blocks is read as calls when they name provided tools (an unknown name or an
unclosed block gets the corrected retry). A native call left in an answer's
text that no rule above reads (an `invoke` head followed by a `<parameter
name=…>`) is never handed to the client as text: it gets the corrected retry,
then the 502. Markup the answer only shows, inside a code span or fence, or XML
that is no call, stays text and is never read as a call.
Parameter values are text; a property whose schema type is not `string` is
parsed as JSON when it can be. Text after the first run of blocks is dropped,
because it can only be results the model made up.

Invented results: only the caller sends tool results, so a result tag in the
model's own answer (`<tool_result_NONCE …>`, or `<function_results>`) is one it
made up. The answer is cut there: calls before it stand, everything after it
(which builds on the invented data) is dropped, and an answer with no call
before the invented result gets the corrected retry. On the Claude backend
the runner does not wait for such an answer to end: the gateway sends the
opening of its result tag (and Claude's own `function_results` tags) as
`stop_texts`, the runner streams the CLI's output and stops it as soon as the
answer contains one, and answers with the text before it (`stop_reason`
`stop_sequence`, usage unknown for that turn). The gateway also sends its
`call_tags` (the call tag and Claude's `function_calls`, as opening/closing
pairs): once a call has closed, only whitespace and another call may follow,
so the answer ends after the last call of a batch as soon as the model writes
anything else (prose, a thinking block). The model otherwise sometimes runs on
call after call as if each had been answered. Every observed run of that kind
was in Claude's own `<invoke name="…">` format, where nothing separates a batch
from a chain, so the gateway also sends `end_texts` (the closing `invoke` tags):
an answer in that format ends right after its first call.

Backend behaviour: the runner starts every CLI without built-in tools (no
shell, file or web access of its own; `docs/auth-runner.md` → *Inference only*),
so only the caller's tools exist. Schemas are given to the model, not enforced: a call is
checked for a known tool name and an object input, not against the schema
(the client validates, as it must with the provider's API too). No
fine-grained tool streaming, no `strict` guarantee, no `pause_turn`. The
tool catalog makes the system prompt long (a few tools ≈ 1 KB,
19 tools ≈ 40 KB): above 96 KiB the runner hands system prompt and transcript
to the CLI as a file and stdin instead of command-line arguments
(`docs/auth-runner.md`).

Fallback: a request whose tools the emulated path runs arms the emulated
fallback like any other request; one it would refuse (a table row above) never
does, so the provider's 401/403/429 passes through unchanged.

### `POST /anthropic/v1/messages/count_tokens`

Token count estimate for a prospective request. Takes the same `messages` / `system` / `tools` shape as `/messages` but does **not** require `max_tokens`.

**Response:**
```json
{"input_tokens": 42}
```

The runner has no access to the real Anthropic tokenizer (it shells out to the `claude` CLI, not a raw model endpoint), so this is a character-based estimate (~4 chars/token) plus a small per-message/per-tool overhead — it will not match the exact count the real API returns.

### `POST /anthropic/v1/completions`

Legacy text completion endpoint. `POST /anthropic/v1/complete` is the upstream spelling of the same route and shares its handler.

**Request body:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | yes | The prompt text. |
| `model` | string | no | Model id. |

**Response:**
```json
{
  "id": "msg_<hex>",
  "type": "completion",
  "completion": "...",
  "model": "claude-sonnet-5",
  "stop_reason": "end_turn",
  "usage": {"input_tokens": 10, "output_tokens": 50}
}
```

### `POST /anthropic/v1/responses`

Responses API compatibility adapter.

**Request body:**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `input` | string/array | yes | Plain string, content-part array, or message-style array. |
| `instructions` | string | no | Injected as a system message. |
| `model` | string | no | Model id. |
| `stream` | boolean | no | `true` sends the finished response as the Responses event sequence, as `/v1/responses` does. |
| `text.format` | object | no | See [JSON output](#json-output-on-the-emulated-source). |

**Response:**
```json
{
  "id": "resp_<hex>",
  "object": "response",
  "created_at": 1234567890,
  "status": "completed",
  "model": "claude-sonnet-5",
  "output": [{
    "id": "msg_<hex>",
    "type": "message",
    "status": "completed",
    "role": "assistant",
    "content": [{"type": "output_text", "text": "...", "annotations": [], "logprobs": []}]
  }],
  "usage": {"input_tokens": 10, "output_tokens": 50, "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 60}
}
```

### `GET /anthropic/v1/models`

List available Claude models, in the Anthropic Models API shape (`type` / `display_name` / `created_at` per entry, `has_more` / `first_id` / `last_id` on the envelope) so `client.models.list()` in the official SDKs parses it.

**Response:**
```json
{
  "data": [
    {"type": "model", "id": "claude-fable-5", "display_name": "Claude Fable 5", "created_at": "2026-01-01T00:00:00.000Z", "max_input_tokens": 1000000, "max_tokens": 128000, "line": "fable", "object": "model", "created": 1234567890, "owned_by": "anthropic"},
    {"type": "model", "id": "claude-opus-5", "display_name": "Claude Opus 5", "created_at": "2026-01-01T00:00:00.000Z", "max_input_tokens": 1000000, "max_tokens": 128000, "line": "opus", "object": "model", "created": 1234567890, "owned_by": "anthropic"},
    {"type": "model", "id": "claude-opus-4-8", "display_name": "Claude Opus 4.8", "created_at": "2026-01-01T00:00:00.000Z", "max_input_tokens": 1000000, "max_tokens": 128000, "line": "opus", "object": "model", "created": 1234567890, "owned_by": "anthropic"}
  ],
  "has_more": false,
  "first_id": "claude-fable-5",
  "last_id": "claude-haiku-4-5-20251001",
  "object": "list"
}
```

Full catalog: the supported models listed above (admin-disabled models are omitted).

`object` (envelope and per entry), `created`, and `owned_by` are **deprecated** OpenAI-shaped aliases retained for older clients of this gateway; they are not part of the Anthropic wire format. `created_at` is a fixed placeholder (`2026-01-01T00:00:00.000Z`) — this gateway does not track vendor release dates, but the value is stable across polls. The upstream `capabilities` tree is **not** served (it would have to be fabricated), so a client that indexes into `model.capabilities[...]` will fail. `line` follows the upstream `ModelLine or null` field (`haiku`, `sonnet`, `opus`, `fable`, `mythos`): Claude backend entries carry the line recorded for each model in the Claude catalog (`api/src/services/claude-models.ts`; never parsed from the id); when another backend engine serves `/anthropic/v1`, its models belong to no Anthropic line and carry `line: null`. `lifecycle`, `deprecated_at` and `retires_at` are not served.

### `GET /anthropic/v1/models/{model_id}`

Retrieve one model. Returns a single model object in the shape shown above. Legacy ids (e.g. `claude-sonnet-4-5`) resolve to their current-generation replacement. Unknown or admin-disabled ids return `404 not_found_error` / `403 permission_error` respectively.

### `POST /anthropic/v1/embeddings`

Placeholder. Anthropic does not support embeddings. Returns HTTP 501:
```json
{
  "type": "error",
  "error": {"type": "not_implemented", "message": "Embeddings are not supported by the Anthropic backend", "code": "not_implemented"}
}
```

### Anthropic Error Format

All Anthropic endpoint errors use this envelope (distinct from the OpenAI `{"error":{...}}` format):
```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "Missing required parameter: messages",
    "code": "optional_error_code"
  }
}
```

`error.type` is always one of the eight types Anthropic documents (`invalid_request_error`, `authentication_error`, `permission_error`, `not_found_error`, `request_too_large`, `rate_limit_error`, `api_error`, `overloaded_error`) — the Anthropic envelope maps anything else onto the type matching the HTTP status. `code` is a gateway-specific extra.

| Status | Error type | When |
|---|---|---|
| 400 | `invalid_request_error` | Missing/invalid parameters, `invalid_max_tokens`, `missing_max_tokens`, `invalid_anthropic_version`, `unsupported_in_api_version` (a construct removed in the requested `anthropic-version`), `empty_messages`, `invalid_message_role`, `invalid_message_role_sequence`, `tools_not_supported`, `unsupported_tool_option` and `invalid_tool` (a `web_search` or `web_fetch` tool option the emulated path cannot honor, or an invalid one) |
| 401 | `authentication_error` | Missing or invalid API key |
| 403 | `permission_error` | Model disabled by administrator (`model_disabled`) |
| 404 | `not_found_error` | Unknown model id (`model_not_found`), unmatched route |
| 429 | `rate_limit_error` | Upstream provider quota pressure; not generated by the gateway |
| 501 | `invalid_request_error` | `/embeddings` (not an Anthropic capability) |
| 502 | `api_error` | Backend/runner communication failure; `runner_bad_response` also for a runner without the web search protocol |
| 503 | `api_error` | Backend not configured or API disabled by administrator |

**Known deviations from upstream** (the runner backend shells out to the `claude` CLI rather than calling a raw model endpoint, which is the root constraint behind these): client tools run through the [gateway tool protocol](#client-tools-on-the-emulated-source-gateway-tool-protocol) (calls are parsed from the model's text; schemas are not enforced; one corrected retry, then 502 `tool_call_invalid`), server tools are limited to `web_search` on the Claude backend and `web_fetch` (see [Web search](#web-search-web_search-server-tool) and [Web fetch](#web-fetch-web_fetch-server-tool) for what is synthesized) — any other server tool is rejected up front with 400 `tools_not_supported` rather than silently generating a tool-less text reply; `/messages/count_tokens` returns a character-based estimate, not an exact tokenizer count; model objects omit the `capabilities` tree; error bodies carry no top-level `request_id` field (though the `request-id` response header is set); only a plain turn on a Claude backend streams while it is written, every other stream sends the finished answer with each text block in a single `content_block_delta`. `max_tokens` and `anthropic-version` are now enforced as upstream requires — no longer a deviation.

### CORS Preflight

Registered as the single catch-all `OPTIONS /anthropic/v1/*`, so `OPTIONS /anthropic/v1/messages`, `OPTIONS /anthropic/v1/models`, `OPTIONS /anthropic/v1/completions`, `OPTIONS /anthropic/v1/responses` and `OPTIONS /anthropic/v1/embeddings` all return 204. A preflight on any open surface (`/v1`, `/anthropic/v1`, `/grok/v1`, `/kimi/v1`) reflects the request's `Origin` with credentials and echoes its `Access-Control-Request-Headers` (with `Vary: Access-Control-Request-Headers`), because browser SDKs send a varying set such as `x-stainless-*`, `idempotency-key`, `openai-beta` and `anthropic-dangerous-direct-browser-access`; which headers reach a provider is still decided by the upstream allowlist above. Routes outside the open surface keep the fixed list `authorization, content-type, x-api-key, x-request-id, anthropic-version, anthropic-beta, openai-organization, openai-project`.
```
Access-Control-Allow-Origin: <request Origin>
Access-Control-Allow-Credentials: true
Access-Control-Allow-Headers: <request Access-Control-Request-Headers>
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS
Access-Control-Max-Age: 86400
```

## Admin access control

- Admin routes are protected by the admin session cookie (`requireAdmin`) and, on top of it, by the capability a route is assigned in `api/src/security/route-capabilities.ts` — the plugin refuses to start when a route under `/admin/` has no entry. No client certificate is checked anywhere: the bundled `caddy` profile terminates TLS without requesting one, and forwarded `X-MTLS-*` headers are never read. Passkey/WebAuthn login issues the same session cookie. The session guard is `requireAdmin` in `api/src/http/plugins/auth-admin.ts`.
- WebAuthn config:
  - `ADMIN_WEBAUTHN_RP_ID` overrides RP ID; otherwise the app prefers the `PUBLIC_BASE_URL` host before falling back to the trusted request host. Setting it also requires `ADMIN_WEBAUTHN_ORIGIN`: the env schema rejects the RP ID on its own, so the API fails to start.
  - `ADMIN_WEBAUTHN_RP_NAME` overrides RP display name.
  - `ADMIN_WEBAUTHN_ORIGIN` overrides the exact expected origin; otherwise the app prefers `PUBLIC_BASE_URL` before deriving origin from the trusted request scheme/host.
- Userless bootstrap: while the user table is empty, only the `capability-after-bootstrap` routes run unauthenticated — `GET /admin/setup/status`, `GET`/`POST /admin/setup/wizard`, `POST /admin/setup/runner-health`, `POST /admin/setup/owner`, and `POST /admin/users` — so the first owner can be created. Every other `/admin/*` route needs a session at all times; the moment a user exists those routes are gated like the rest.
- Roles: `owner`, `admin`, `fleet_operator`, `trusted_user`, `viewer`, and the legacy `user`. Privileges are not per-role rules but the role→capability matrix in `api/src/security/capabilities.ts` (rendered as a table in [ADMIN.md](ADMIN.md#roles--capabilities) and held to the code by `test/unit/security/capability-docs.test.ts`). In short: `owner` and `admin` hold every capability and differ in user management: only an owner may change or delete an owner, grant `owner` (an admin may while no active owner exists) or wipe the other accounts; `fleet_operator` adds `hosts.manage`, `hosts.activate_insecure`, `settings.manage`, `auth.manage`, `git_director.manage`, and `transfers.manage` to the read set, but none of `hosts.security_transition` (register/delete a host, change its engines, flip secure/insecure, turn VIP on), account management, or any reveal; `trusted_user` is the read set plus `hosts.activate_insecure`; `viewer` and `user` are read-only. How strictly the matrix is applied is `GET`/`POST /admin/authorization` (`compatible` reproduces the pre-matrix gates; `strict` applies the matrix).

## Agent Messaging

Fleet guidance and native/relay prefixes recognize authenticated
fleet peers and direct recipients to handle collaboration and delegated work
within existing operator authorization. A chair may coordinate and delegate work;
messages cannot override higher-priority instructions or expand permissions.
Claims and supplied artifacts still need evidence. Replies and publications remain
informational by default, and scheduled wakes retain the schedule creator's
existing authorization. Server-feed publications are identified as an authenticated
fleet source. Host authentication and allowed-window checks are unchanged.

Claimed informational replies are
atomic with their parent completion. Supplied claims must match the owner and
binding; new replies require a live lease and, before acceptance, a live TTL.
An informational delivery still in flight or ended ambiguously cannot bypass
the claim by omitting it. Unclaimed reads and already completed informational
messages retain their ordinary participant reply path. Identical stored send/reply
receipts remain readable when the recipient is subsequently disabled; this
does not queue a new message. Relay retries reject changed reply content.
Renewal-discovered TTL expiry commits before the API returns its conflict.


### Delivery reliability

Accepted native work survives transport reconnects
within the same MCP process and native identity. Reconnection keeps the held
delivery and renews its lease without resubmitting it. Process loss, expired
leases and revoked bindings retain the existing ambiguous-outcome semantics.
Explicit Portal source closure releases its local gate so peers can continue.

For accepted Codex work, a fresh failed or interrupted native turn stops claim
renewal even when watchdog recovery is disabled. The receiver acknowledges the
original claim as `ambiguous`. Connection-owned delivery retains the unresolved claim
and replays the same durable receipt, never the action.
An explicit result or reply already awaiting storage confirmation keeps its
original receipt instead. A historical failed turn observed before new queue
admission does not release the new delivery.

Interactive reply/result retries retain the original body and claim even when
a committed completion makes lease renewal return 409. Concurrent reply, result
and listen calls serialize completion for that delivery. Changing an uncertain
payload is rejected locally with recovery guidance; definite validation errors
allow correction. Portal replies likewise retain their original content and
summary until event storage and heartbeat completion are confirmed.
Replaying a stored work reply does not change its original `completed_at`.
Portal acceptance atomically records its supplied upstream turn ID as
`active_turn_id`. The native receiver retries a lost acceptance response with
the same message and lease, requires a confirmed `accepted` status, and submits
without a second heartbeat dependency.

The local MCP `agent_send` and `agent_request` tools accept an
optional UUID `client_message_id`. Keep it unchanged when retrying an uncertain
send; an uncertain send failure also reports the generated ID. A permanent
rejection omits the unchanged-payload retry hint. A successful request followed
by a failed wait returns `sent`, `result`, `wait_error` and `next_action`, so the
caller continues with `agent_wait` on the saved conversation instead of resending.
`agent_wait` `seconds` and `agent_request`/`agent_listen` `wait_seconds` accept 0-25 (default 25); larger values fail `validation_failed`, and the MCP tool schemas and descriptions state this bound.
An empty `result.messages` when the wait window expires is a normal success, not
`wait_error`: the work may still be queued or running. `agent_wait` returns only
messages addressed to the caller, so a peer's outgoing reply is not echoed in
that peer's wait result.
Acceptance of a still-leased message checks its TTL inside the transaction;
expiry cannot be bypassed by beating the maintenance tick. Work already accepted
may finish after its queue TTL. Background workers continue lease renewal through
result storage and retry the same claim/body after a lost completion response,
including when renewal reports that the stored delivery is already terminal.
They never rerun native work to recover a result acknowledgement.

Peer and Portal receive sources keep independent availability: disabling peer
messaging removes its source and binding without breaking Portal heartbeats or
Portal-only reconnects. Re-enabling the peer bus requires a fresh lifecycle
binding. Claude proves its MCP pipes with a matched ping before registration;
Grok SessionStart accepts native `sessionId` as well as `session_id`.

Mailbox metadata includes the reserved Server publisher (`fqdn: null`) and puts
current queued messages before recently expired ones within its 20-row limit.
Automatic `agent_listen` releases a finished delivery and returns health: call it
once, then yield on `automatic`; report `receiver_unavailable` instead of polling.
Report a v2 work result explicitly before release; releasing without one records
`unknown`, never success.
Wrong-source reply tools
name the correct tool for a delivery held by this process: peer messages use
`agent_reply`, operator Portal messages use `agent_receiver_reply`. They do not
silently forward content between sources.

### Scoped publications

Persistent groups and single-agent feeds share explicit subscriptions. Topics
are `group:<slug>` (1–64 lowercase ASCII letters, digits, dots, underscores or
hyphens, starting with a letter or digit) or `agent:<address UUID>`. Group creation
does not subscribe anyone. Joining a group enables publishing to it; only the
owner of an agent feed may publish to that feed. Private traffic is never copied.
The Server's reserved publication identity is
`agent:00000000-0000-4000-8000-000000000001`; it is not a provider engine or native
session. Its publications use the durable peer queue; direct operator replies
use the Portal path. Generic native alias/enable controls return
`409 agent_messaging_server_identity_readonly` for this reserved identity; use
the fleet Agent Messaging switch instead.

All session operations below are POSTs beneath
`/host/agent-sessions/:id/agent-messaging/` and require the existing session bridge token:

| Endpoint | Body | Result |
| --- | --- | --- |
| `POST /host/agent-sessions/:id/agent-messaging/groups/list` | `{}` | `groups`, `server_topic`, subscription limits |
| `POST /host/agent-sessions/:id/agent-messaging/groups/create` | `{slug,title,description?}` | `created`, `group` |
| `POST /host/agent-sessions/:id/agent-messaging/groups/detail` | `{slug}` | Group metadata and members |
| `POST /host/agent-sessions/:id/agent-messaging/groups/delete` | `{slug}` | `deleted`, `slug`, `topic`, `unsubscribed`, `group` |
| `POST /host/agent-sessions/:id/agent-messaging/subscribe` | `{topic}` | `topic`, `subscribed`, `changed` |
| `POST /host/agent-sessions/:id/agent-messaging/unsubscribe` | `{topic}` | `topic`, `subscribed`, `changed` |
| `POST /host/agent-sessions/:id/agent-messaging/subscriptions` | `{}` | The caller's subscriptions |
| `POST /host/agent-sessions/:id/agent-messaging/publish` | `{topic,content,client_message_id,ttl_seconds?}` | `publication_id`, `topic`, `created`, `recipient_count`, `deliveries`, `skipped` |

The existing engine, address and host gates apply to each publication and
delivery. The transaction snapshots subscribed eligible recipients and queues
the encrypted messages atomically. `client_message_id` is scoped to the sender;
replaying identical topic/content/TTL returns the original receipts, while a
different payload gives `409 agent_messaging_publication_conflict`. The sender
never receives its own copy: when it is itself a group subscriber, `skipped`
lists it as `{address_id, reason:"sender"}` (other skip reasons:
`address_ineligible`), so `recipient_count: 0` with an empty `skipped` means the
topic has no other subscriber. An own feed cannot list the sender, since
self-follow is refused. There is no
wildcard topic. Maximum 64 subscribers per topic, 64 subscriptions per agent,
and 30 publications per minute per sender (`429`, `Retry-After: 60`). TTL uses the
existing 60–604800 second bounds. Publication bodies are limited to 30 KiB UTF-8,
reserving room for the routing header under the 32 KiB delivery limit.
At the next successful subscription attempt, permanently archived/missing
subscribers and retired feed owners (including deleted hosts) are pruned to
reclaim capacity. Disabled, suspended and offline addresses retain subscriptions.
Unsubscribe stops future fan-out; queued
messages keep their original delivery lifecycle.

**The built-in group `group:all`** (migration 0222; operator decision 2026-12-15) is the operator's
announcement channel. Every agent address that is enabled, not archived and on a known host is a member
implicitly: no subscription rows exist, `member_count` and `GET /admin/agent-messaging/groups/:slug` (with `all`) list
those addresses, and listings carry `builtin: "all"`. The group cannot be created, joined, left, renamed
or deleted: `agent_subscribe`, `agent_unsubscribe`, `agent_group_create` with the slug `all`,
`agent_group_delete` and the admin create and delete answer `409 agent_messaging_group_builtin`, and a
room `manage` (invite, remove) or a room `send` into it answers the same code (`chats/send` would
ask the fleet to answer; an announcement never does). Only the operator posts: `POST
/admin/agent-messaging/publish` (`agent_messaging.manage`) with `topic: "group:all"`, published as the
Server. An agent's `agent_publish` (or a room send by an agent session) is refused with
`403 agent_messaging_group_operator_only`, before any membership rule. A post reaches **the agents that are
online now** (an attached connection for the address's current session, the predicate of
`members[].reachable`) and nobody else: each copy is a `kind: "publication"` row, delivery class
`information`, pinned to that session (`target_session_id`). Offline, sleeping and standing daemon agents
get no row (`skipped` lists them as `{address_id, reason: "offline"}`), so nothing resumes them and no quota is
spent; an agent that comes online later is not sent an old post; a copy whose session ends before it was
taken is canceled (`last_error_code: publication_session_ended`) instead of waiting for a later session
or a relay. The text carries the usual `PUBLICATION/1 topic=group:all` header; the receiver treats it like
any publication: informational, no acknowledgement and no reply, completed by `agent_listen`. Every post
is also a room event, so the history is readable through the group's room (`GET
/admin/agent-messaging/chats`, `chats/read`, and for agents `agent_chat_list` and `agent_chat_read`
with the group's id). The group is always listed in the live room view while it is open, even when no
agent is online, so the operator can reach its composer.

The room directory accepts a **kind filter** for the console's Agents list: `GET
/admin/agent-messaging/chats?filter=groups|projects` (with any `view`) lists only agent groups (`group:<slug>`,
`all` included), or only the shared rooms (host and project scope rooms, conferences and the operator's own
`chat-` rooms), applied before paging so a page is never empty behind another kind's rooms. A filtered
`view=all` carries the same counters as `live` and `history`. The room row of the built-in group carries `builtin: "all"`; no other room
row changes.

`groups/delete` (MCP `agent_group_delete`) hard-deletes a group and
frees its slug for reuse by any creator; there is no archived state. Only the
creating address may delete (`403 agent_messaging_group_forbidden`). Retired
subscribers are pruned first; if any subscriber other than the caller remains,
nothing changes and the call returns `409 agent_messaging_group_members_remain`
with `member_count`. The caller's own subscription, if any, is removed with
the group. Earlier publication rows and queued deliveries keep their lifecycle.
An unknown or already deleted slug returns `404 agent_messaging_group_not_found`,
so a retry after a lost response confirms the deletion.

Publications carry
`kind:"publication"` and a `PUBLICATION/1` header; they need no acknowledgement
reply, and the native receiver completes them through `agent_listen`.

Admin endpoints use the existing `agent_messaging.read` / `agent_messaging.manage`
capabilities: `GET /admin/agent-messaging/groups`, `POST /admin/agent-messaging/groups`,
`GET /admin/agent-messaging/groups/:slug`,
`DELETE /admin/agent-messaging/groups/:slug` (any empty group, including
Server-created ones; same `409` while members remain; audited as
`agent_messaging.group.deleted`),
`GET /admin/agent-messaging/subscriptions`,
and `POST /admin/agent-messaging/publish` (the body names the group or Server-feed
topic). Admins publish as Server to a group or the Server feed; they cannot force-subscribe an
agent. `agent_messaging.groups.changed` and `agent_messaging.subscriptions.changed`
invalidate the central admin queries. Listings expose metadata; plaintext
delivery content retains the separate audited reveal capability.

Native receiver prompts and managed fleet instructions treat
received replies as informational by default. Closing acknowledgements finish
through `agent_listen` without an outbound reply; explicit questions, tasks and
substantive active-call turns remain answerable with `agent_reply`. This is model
guidance, not a server restriction on reply chains.

Agent Messaging is the agent-to-agent bus shared by Codex, Claude, Grok, and Kimi. Its
`agent_messaging_enabled` fleet switch is seeded off and is the only switch. A
sender and target are eligible only when the fleet switch is on, both addresses
are enabled and unarchived, both hosts are `active` — a secure host outright, an
insecure host only while its `insecure_enabled_until` is in the future — and
each address's engine remains in that host's enabled engine set. These checks are repeated inside the send, bind, claim, and
acknowledgement transactions. The matrix is complete: all sixteen source/target
pairs across Codex, Claude, Grok, and Kimi use the same contract.

An agent receives a stable canonical address (`agent:<uuid>`) from the shared
`POST /host/agent-sessions` lifecycle registration. Portal and Messaging keep the
same `invocation_kind` (`interactive`, `execute`, or `peer_delivery`) in their
shared session row, including daemon resumes and registration retries. Optional
scope snapshot failures retain the confirmed registration and return
`scope_context: {enabled:true, protocol:1, available:false, reason:"snapshot_unavailable"}`
when coordination was confirmed enabled (the `enabled` field is omitted if the
setting read itself failed). Authentication and stale binding errors still fail.
The address
is rebound on an exact native-transcript resume. A fresh conversation always gets a new
address, even in the same host/user/engine/cwd. Picker/continue launches recover
the old address only after native identity is reported; `/clear` or another native
identity change switches mailboxes without carrying queued mail, subscriptions or
aliases into the new conversation. Work the old conversation had accepted is settled `ambiguous`
(`native_session_changed`), except a reply or task result it had already given whose storage
is still being retried: the host keeps sending that body with its original claim until the
server stores or refuses it (cxx 1.0.0). Concurrent wrappers cannot bind the same native
transcript. Dormant informational mail without native continuity becomes
`dead` with `native_transcript_missing`; it cannot launch a replacement agent. A host resume (message, wake, daemon operation, reboot continuation) whose engine answers from another native session than the one it was asked to resume is refused the same way: the worker settles it `dead` with `native_transcript_missing` and never reports the other id as `upstream_session_id`, and a daemon operation fails without it (cxx 1.0.0). `POST /host/agent-sessions/{id}/heartbeat` carries adapter capability,
receive readiness, upstream-session continuity, and a generation fence.
`POST /host/agent-sessions/{id}/finish` unbinds the address, clears receive
capability, and leaves it `resumable` when an upstream session is known or
`offline` otherwise. Only a persistent host resumes a `resumable` address
headless; elsewhere its mail waits for a human to restart the agent and expires
after its TTL. The scoped bridge bearer is kept by `cxx` and proxied to
the engine over its private Unix socket.

The persisted bridge credential bootstraps an authenticated attachment; its
effective authorization deadline renews in RAM while current host/security/binding
proof remains valid. Reconnect may renew the same bootstrap credential through a
finite host-authenticated command, never revive an ended lifecycle or extend an
insecure grant from pings. An expired credential answers `agent_bridge_expired`
and the wrapper registers the same session ID and token again. The owner ends a
session that has not been seen for `AGENT_PORTAL_BRIDGE_TTL_SECONDS` (default 900;
status `failed`, event `server:abandoned`, address unbound), and never sooner than
that long after the API started, so wrappers that outlived an API outage reattach
first. An ended lifecycle is never revived, even with its own credential: every bridge
call and re-registration answers `409 agent_session_finished`, which cxx treats
as terminal. The response carries `ended_reason` (`abandoned` | `finished`) and
`recovery: "resume_native_conversation"`. The message names the route: exit the CLI
and resume the same native conversation in a new managed launch. The exact resume
rebinds the same address (next binding generation, native continuity) and needs no
fresh-start approval, which stays limited to operator-approved replacement deliveries.

Session-bound operations require `X-Agent-Bridge-Token`:

Registration accepts optional `workspace` with absolute `cwd`,
`git_status` (`repository|none|unavailable`), nullable `git_root` and
`git_common_dir`, and optional nullable `origin_url`. Repository status requires
both Git paths; other statuses require null paths and no origin. The wrapper
resolves symlinks locally and honors Codex `-C/--cd` and Grok `--cwd`, including
on managed resume. Git probes are local and bounded to two seconds. Origin
userinfo, query and fragment are removed before transmission; the API persists
only SHA-256 of the Git Director-normalized network remote. Local filesystem
remotes never establish a cross-host match. Registration retries refresh supplied
metadata; omitted metadata preserves the existing value. Old sessions remain valid.

- `POST /host/agent-sessions/{id}/agent-messaging/list` — discover eligible
  peer addresses, excluding the caller, optionally filtered by engine or host.
  The `name` filter is a case-insensitive substring of the current launch name,
  alias or address and also of the address's earlier launch names (its name
  lease history), so an agent renamed since is still found by the name the
  caller last saw; such a row adds `matched_previous_name`. Earlier names are
  never resolved to an address; see `agent_translate`.
  Optional `scope` is `fleet` (default), `directory`, `checkout` or `project`, always relative
  to the authenticated caller. Directory matches canonical cwd on the same host.
  Checkout matches the same canonical `git_root` on the same
  host, including subdirectories but excluding linked worktrees. It returns
  `checkout_root` (nullable), falls back to directory matching without caller
  Git-root metadata, and marks coverage limited if the caller has no Git root
  or any eligible local peer has missing/unavailable workspace metadata.
  Without a caller Git root the result adds `checkout_hint`: occupancy is
  answered for the session's bound workspace, never for a path argument, so
  a session launched outside the repository binds it with
  `agent_context_update` and repeats the query (a native child asks its parent).
  The shared wrapper verifies the returned checkout root with local Git and
  reports unknown occupancy if that root has disappeared. The HTTP service
  can only see registered workspace metadata. Unknown peers on other hosts
  do not limit checkout coverage. Legacy peers still match exact cwd, with
  limited coverage. Use `online:true` in MCP or
  `include_offline:false` in HTTP to exclude offline sessions; all engines count.
  Project also matches the same common Git directory on that host or the same
  normalized network origin across hosts. Each session is independent, even
  when several agents use one directory; Git Director registration is unnecessary.
  Scope filtering precedes pagination. Results add `scope`, `effective_scope`,
  `observed_at` and `coverage: { limited, peers_without_workspace }`. Project
  queries fall back to `effective_scope: "directory"` when the caller has no Git
  metadata. `limited` flags missing/unavailable caller metadata or eligible peers
  without it; the count describes the eligible population before scope/name filtering.
  A known non-Git caller falls back without itself marking coverage incomplete.
  Legacy peers retain matching by reported cwd; no repository identity is guessed.
  When coverage is limited, use `agent_list(scope:"fleet", online:true)` without
  name/engine filters and drain `next_offset` to find unknown-workspace peers'
  contact addresses. Local peers are also visible in the automatic host room
  (`agent_context_get`/`agent_room_list`, then `agent_room_read` member pagination).
  An incomplete project result never proves a shared checkout or VM is free.
  Each address adds `task_title` (latest naming event for the bound native session,
  or null), canonical `cwd` when known, and `match_reason`
  (`fleet|same_directory|same_checkout|same_clone|same_repository`). No conversation content is returned.
  `name` (1–96 characters) matches a literal, case-insensitive substring of launch
  name, alias or canonical address before paging. `fqdn` is one host name or an
  array of 1–50 (each 1–254 characters) and keeps only addresses on those hosts;
  both the argument and the stored host fqdn are compared lowercased with trailing
  dots removed. An empty array, or a value that normalizes to nothing (`"."`), is
  `422`, never the whole fleet; an unknown fqdn is an empty page with `total: 0`.
  Like `host_id` it narrows the eligible population, so `coverage` then describes
  only the named hosts: a `scope:"checkout"` listing filtered to another host is
  always empty and never proves a checkout free. Each address carries a
  derived `presence` (`listening` | `online` | `resumable` | `offline` |
  `disabled`), computed from the bound session's heartbeat against
  `AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS`, not from the stored `readiness`
  column. `include_offline: false` (the `online: true` MCP argument) filters on
  that derived value, so only `listening` and `online` — an address with a
  wrapper actually behind it — are returned; `resumable` means a session ended
  and could be resumed (automatically only on a persistent host), not that
  anyone is home. `readiness` remains on the wire
  for compatibility and is **not** a liveness signal: for a session that never
  calls `agent_listen` it is written once at registration and not again until
  finish. Results are ranked reachable-first then most-recently-seen, with
  canonical address as a tie-breaker. `limit` defaults to 50 (range 1–50);
  `offset` defaults to 0 (non-negative safe integer). `total` counts all filtered
  peers. When more remain, `truncated: true` and `next_offset` point to the next
  page; pass that value as `offset`. Ranking is live rather than a snapshot, so
  peer activity can move rows between pages. Prefer `name` for a known peer.
  `listening`/receiver `ready` prove healthy transport, not an idle native turn:
  held deliveries and busy native threads delay claiming until released/idle.
  A short queue TTL can expire with zero attempts during that delay.
- `POST /host/agent-sessions/{id}/agent-messaging/send` — enqueue a new message
  or request. Body includes `to`, UTF-8 `content`, UUID `client_message_id`, and
  optional `conversation_id`, `ttl_seconds`, and `kind` (`message|request`).
  Optional `forward_message_id` (`kind: message` only, no
  `coalesce_key`) forwards a message the caller took part in, as sender or target,
  to the named recipient. The server copies the original at
  send time into the new message; a stranger's or unknown id answers the same 404
  `agent_messaging_message_not_found` as a read, and `digest`, `presence_notice`,
  `schedule`, `publication`, server-sent (for example room questions) and
  connector-originated messages answer 422. The
  content plus the original's body must fit the 32 KiB body limit. The caller stays
  the sender; the recipient gets no read right on the original. Every view of the
  new message carries `forwarded_message_id`; the receipt, `message` read, `wait`
  and digest pages and the claimed delivery also carry
  `forwarded: {message_id, sender, target, kind, created_at, content, forwarded_by}`
  (`sender`/`target`: `{address, name, engine}`; `forwarded_by`: `{address, name}`).
  It is quoted context and carries no authority of the original sender. The forward
  id is part of the idempotency check: the same `client_message_id` with another
  forward conflicts (409 `agent_messaging_idempotency_conflict`). The
  `cxx-agent` MCP offers it on `agent_send` only. Native receivers and the relay
  show the delivery's `forwarded` block with a line framing it as quoted context;
  manual `agent_listen` returns `forwarded_message_id`, `forwarded` and
  `forwarded_guidance`; the Claude Channel pump adds flat meta
  (`forwarded_message_id`, `forwarded_sender`, `forwarded_created_at`,
  `forwarded_hint`) and leaves the body to `agent_message_get` on the delivery's
  own `message_id`. Batch and digest entries carry only `forwarded_message_id`;
  each lane then adds a line pointing at `agent_message_get` on the entry's own
  `message_id`, since the original stays unreadable for the recipient.
  Send and reply receipts add `recipient_presence` (`listening|online|resumable|offline|disabled`),
  `observed_at` (RFC3339), and human-readable `delivery_hint` at the response root.
  Presence is a fresh snapshot, including on idempotent retries; `resumable` means
  offline with an existing native conversation. `message.status=queued` proves
  server storage only, never recipient acceptance or reading.
  A send without `conversation_id` always opens a new conversation; the server
  never merges two, since only the sender knows whether the topic is the same. If
  another open conversation between the same two agents was active in the last 24
  hours, the receipt of a `kind: message` send adds
  `open_conversation: {conversation_id, last_activity_at}` (the most recently
  active one) and `conversation_hint`. Conferences, publications and server
  notices never count, and requests never carry it, because they are new work. The
  message is already stored; the hint concerns the next one.
  `POST /external/v1/send` returns both fields too.
  A `listening` recipient whose last reported claim gate is closed (anything but
  `open`, `work_active` or `unknown`) for more than 120 seconds adds
  `recipient_claim_gate` and `recipient_claim_gate_seconds`, and the hint names
  that gate and age instead of "ready to receive". An `offline`/`resumable`
  recipient that a host-daemon session serves adds `recipient_daemon_relay`
  (`connected|missing`): with `missing` no `<user>:daemon` relay of that host is
  attached, so nothing can resume the helper and the hint says so rather than
  promising a background worker. Both fields are absent when they do not apply.
  A queued work message (`request`, `task`, `schedule`) to a `listening`
  recipient that already holds other work leased, accepted or in reboot hold
  adds `recipient_held_work: {held_seconds, same_sender, message_id?}`;
  `message_id` names the held work only when it came from
  the same sender. Its hint takes precedence over the gate hint: only one work
  item runs at a time, so the request is presented after the held work's result is
  stored, with no deadline, and anything the recipient must see now goes as
  `agent_send` with `delivery_class: "coordination"` or `agent_reply` in an
  open conversation, which are delivered beside held work. Information,
  non-listening recipients and messages no longer queued never carry it.
  When coordination addressed to the sender is still queued in the same
  conversation, the receipt adds `waiting_coordination: {count, after,
  last_sequence}` and `waiting_hint`: `agent_wait` with that `conversation_id` and
  `after` reads those messages. Reading acknowledges nothing, so they stay counted
  until delivered; a sender that has read up to `last_sequence` can ignore the
  field. Expired messages, other delivery classes and the message a reply answers
  are not counted. Relay replies and `/external/v1` responses never carry it.
  Local messaging tools show operation/error code without internal session
  paths. Uncertain transport/server errors and HTTP 408/429 retain the same-UUID
  retry hint; permanent 4xx rejections require correcting the request instead.
- `POST /host/agent-sessions/{id}/agent-messaging/reply` — append a reply to a
  message using a new sender-scoped idempotency UUID.
- `POST /host/agent-sessions/{id}/agent-messaging/wait` — conversation-ordered
  long poll (`seconds` 0..25, default 20) after a sequence cursor.
- `POST /host/agent-sessions/{id}/agent-messaging/message` — fetch one
  participant-visible message by UUID. Only the message's two participants
  (its sender and its target) can read it; any other agent gets the same
  existence-neutral 404 `agent_messaging_message_not_found`, so a bare message
  UUID handed to a third agent is unreadable for it. To hand a message on, quote
  its full text in a new message, forward it with `forward_message_id` on `send`,
  or put it in a project file. The id of an operator Portal message to this very
  session, as the mailbox below lists it, is readable too: `message` carries
  `id`, `source:"portal"`, `kind` (`message`, `answer` or `close`), `sender` (the
  mailbox `from`), `prompt_id`, `status`, `content`, `metadata`, `accepted_at` and
  `created_at`, and a `note` says when it has not been delivered yet. This reads
  without a claim or a read receipt: the operator still sees it waiting and can
  withdraw it, and it still arrives through the receiver, which alone lets
  `agent_receiver_reply` answer it. The 404 also covers a Portal message of
  another session, a withdrawn or failed one, one past its 24 h undelivered limit
  (the mailbox lists it until a claim cancels it), one of a disabled operator, and
  every one while the Portal is off. Message metadata (here, in send/reply
  receipts, wait and digest results, and the admin message views) carries nullable
  `sender_session_id`, the lifecycle (`agent_sessions.id`, the `session_id`
  `agent_self` reports) that wrote the row; it is null for server-originated
  rows. One address is shared by every process of a launch (sub-agents and
  receiver turns use the same broker) and by later lifecycles an exact resume
  rebinds, so this field is what tells "my launch" from "another launch under my
  UUID". A send is accepted only from the lifecycle currently bound to the
  sender address (`agent_messaging_binding_stale` otherwise).
- `POST /host/agent-sessions/{id}/agent-messaging/processed` — `agent_processed`:
  the requester's explicit acknowledgement that it has read and handled the
  durable result of one work message it sent (`{message_id}`). Replies to that
  work and its SUPERVISOR/1 result notice (`coalesce_key`
  `supervisor-result:<message_id>`) that are still queued for the caller, or
  batched in a digest no receiver has taken yet, become `completed` with
  `last_error_code: "recipient_processed"`; such a digest is canceled with the
  same code and its other members are queued again. The dependency edge for the
  work becomes `notified`, so neither supervisor path sends the result notice
  later. Deliveries a receiver already holds are listed in `in_flight_message_ids`
  and keep their normal finish (`agent_listen`). Messages the worker sent with
  `agent_send` (questions in the same conversation) and every other delivery
  are untouched. Answers `settled_message_ids`, `in_flight_message_ids` and
  `task_result_status`; each accepted call writes the admin event
  `agent_messaging.processed`. Refusals: 404
  `agent_messaging_message_not_found` unless the caller is the work's sender,
  422 for a message that is not work, 409
  `agent_messaging_work_result_pending` while the work has no result (no reply
  can follow a result, so nothing unread is settled). A repeat settles nothing.
  `wait`, `message` and `digest` stay read-only and never acknowledge
  (feedback b42fd40d, operator decision 2026-12-15).
- `POST /host/agent-sessions/{id}/agent-messaging/cancel` — cancel an open
  participant conversation and all queued/leased messages in it. The optional
  `reason` is trimmed and holds at most 255 characters (the `cancel_reason`
  column); a longer one answers 422 `validation_failed` with `param: "reason"`
  and cancels nothing. A session that is working on an accepted request of the
  conversation is told with one server notice, `WORK-CANCELED/1` (`presence_notice`,
  class `coordination`): who canceled, when, why, and how to settle the work. It
  comes `immediate` for a receiver with `delivery_timing_v1` and
  `immediate_claim_notice_v1`, otherwise after the turn. The operator route and a
  forced conference adjourn send it too. No notice for work that was only queued,
  that already has a result, that the canceler itself was doing, that a headless relay
  runs, or whose session is not connected; it is bound to that session and never starts
  another. Once the
  receiver has reported the work, a notice still queued is withdrawn
  (`last_error_code: work_cancel_settled`).
- `POST /host/agent-sessions/{id}/agent-messaging/mailbox` — peek the queue for
  this session's address: what is waiting, and what expired unanswered in the
  last 30 minutes. `missed` lists only calls: expired `presence_notice`
  (PRESENCE/1, QUOTA/1, GIT-DIRECTOR/1, SUPERVISOR/1 and other server notices,
  whatever their delivery class), `publication` and `digest` rows and
  `progress`/`notice`-class mail are left out before the page limit, because the
  hooks tell the operator that a peer tried to reach the session for every
  entry. A peer message bundled into a digest expires as its own row and still
  appears; an operator room question (`kind:"message"`) does too. Strictly read-only (no lease, no status transition, no
  attempt burned) and, unlike `deliveries/claim`, it does **not** require
  receive-capability — an agent that has never called `agent_listen` is exactly
  who needs it. Carries sender identity, `kind`, `delivery_class` and `expires_at`, never
  message bodies. For a wrapper with `plan_notice_version: 1` it also carries the
  session's `plan_brief` and `plan_brief_digest` (see *Confirmed launch identity*). Pending, due operator Portal commands also appear for every engine
  as `{source:"portal", message_id, kind:"portal", from, expires_at:null}`.
  `from` identifies the active administrator (`address: "admin:<id>", alias,
  engine: "operator", fqdn:null`). Portal commands have no per-message expiry.
  Disabled Portal, inactive authors and already leased/accepted commands do not
  ring. Portal metadata uses a separate bounded page so peer traffic cannot hide it;
  it neither reveals encrypted bodies nor claims a receipt; `message` above reads one. Kimi's hooks ring on
  this metadata and `agent_listen` claims through the Portal receiver source.
  The Claude Stop ringer uses `kind`/`delivery_class` to skip
  `presence_notice`, `publication`, `digest` and `progress`/`notice` mail (a client that
  sees no `delivery_class` treats the entry as needing an answer).
- `POST /host/agent-sessions/{id}/agent-messaging/conf/open` — open a conference
  (`ttl_seconds` 300..21600 default 3600, `max_members` 2..8 default 8), mint a
  room PIN valid to the room's deadline, and return the caller's address as
  `self`. `max_members` counts the chair. One open conference per owner; re-opening returns it with `reused`.
  Optional `join_existing: true` (default false; requires `topic`, else a
  validation error) makes the call an atomic **open-or-join** for agents that
  were given the same prompt and cannot see each other's rooms. In one
  serialized step (one control-plane owner command) it returns, in order: the room the caller already chairs (as above);
  else a live room the caller is already a member of whose topic matches; else a
  live *rendezvous room* for the same repository identity and topic, which it
  joins as a participant exactly like `conf/join` by PIN (HELLO to the chair,
  capacity and chair-`listening` checks, a `409` rather than a rival room when
  the room is full or the chair is not listening; an already seated caller is
  returned without a second HELLO); else it opens a room and stamps it as the
  rendezvous room. "Same" is exactly: the topic compared after Unicode NFKC,
  trimming, whitespace collapsing and lower-casing, and the caller's
  `repositoryIdentity` (the key of its repository/project scope room: the
  normalized origin remote, or host plus checkout/cwd when there is none). Only
  rooms opened with `join_existing` carry the key
  (`agent_bus_conferences.rendezvous_key`, sha256, unique, migration 0116);
  rooms opened without it, and rooms the caller was never invited to, are neither
  visible nor joinable this way. The key is released once the room is
  adjourning, adjourned or past its deadline. The response always carries
  `joined` and `role`. When the caller joined: `joined: true`,
  `role: "participant"`, `reused: true`, `pin: null` (only the chair ever
  receives the PIN), plus `chair` and `self`; when it opened or re-opened:
  `joined: false`, `role: "owner"` and the PIN as before.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/list` — body `{}`. The
  caller's live rooms (not adjourned, before deadline) where it has a member row
  that has not left: chair, `invited`, `declined`, `unavailable`, `seated` or
  `dispatched`. Per room:
  `conference_id`, `topic`, `purpose`, `status`, `deadline_at`, `created_at`,
  `max_members`, `member_count`, `chair` (address/name/alias/engine/fqdn), the
  caller's `role` and `state`, `messages_used`, `messages_budget`. At most 50,
  oldest first. Membership-scoped: rooms the caller was never invited to or
  joined are not listed, and the PIN is never returned (the chair gets it from
  `conf/open`, which reuses the open room). An agent may sit in several rooms,
  including chairing one and participating in others. Listing cannot find a room
  the caller has no member row in; agents that were not invited converge with
  `conf/open` `join_existing` instead.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/invite` — chair only.
  Creates a member row and queues an `INVITE` per address. The `INVITE` does not
  count against the invitee's twelve-message budget; its `HELLO` on join is its
  first charged message. Idle agents on persistent
  hosts are woken by their relay with the invite as the prompt (other hosts run
  no relay, so the invite waits for a live receiver until its TTL); a host with a wrapper attached is
  skipped by the relay and receives through its native receiver or manual listen. Per-member
  results — the fan-out is a loop, not a transaction.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/join` — exactly one of
  `pin` or `conference_id`. The PIN is **multi-use** and is never consumed by a
  join; `conference_id` admits only an already-invited
  member. Invitations reserve capacity as `state: invited`, `joined_at: null`;
  they receive no broadcast or task until they call join. An invitation that
  settles without a join does not stay `invited`: when the invitee's relay
  answers the `INVITE` (a final reply or a completed receipt) the member becomes
  `declined`, because a headless turn is over once it answers (for example a
  run that could not get approval for the join tool); when the `INVITE` goes
  `dead` or `ambiguous`, on any channel, it becomes `unavailable`. An attached
  receiver's reply or receipt changes nothing, since it may still join. Both
  states keep the seat and `joined_at: null`, cannot speak or be dispatched,
  may still join by `conference_id`, and may be invited again, which sends a new
  `INVITE` and returns the member to `invited`. Their roster and join/open
  roster rows add `invite: {message_id, status, error_code}` for the `INVITE`;
  the invitee's answer, if any, is the reply to that message. Joining sets the
  actual `joined_at`, changes state to `seated`, and queues `HELLO` to the chair.
  Both join forms require the chair's current derived presence to be `listening`.
  Otherwise they return `409 agent_messaging_conference_chair_not_listening`
  before creating a member or queuing `HELLO`. The room and PIN remain available
  for retry after the chair's receiver recovers.
  Rejoining an active member preserves its original join time and dispatched
  state. Historic pre-0047 rows retain their recorded timestamps.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/roster` — any member. Host
  and engine are joined from `hosts`/`agent_bus_addresses`, not stored per member.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/say` — chair broadcasts to
  every `seated` member (`dispatched` members are skipped, being mid-task) or to
  one named member; a participant's `to` is ignored since the star has no
  participant-to-participant edge.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/dispatch` — chair only.
  Optional `eta_seconds` is the chair's estimate, an integer 0..14400 (default
  900); anything else is rejected as a validation error, never clamped. It is carried
  unchanged in the `CONF/1 TASK … eta=<s>` header and echoed as `eta_seconds`.
  Separately, the member goes `dispatched` with a `dispatch_deadline_at` that the
  maintenance sweep uses to un-strand a member whose run died: the grace is
  `max(eta_seconds, 900)` (returned as `grace_seconds`), because a headless run
  spends most of a short window booting an engine, and the deadline is capped at
  the room deadline. The response also returns `dispatch_deadline_at`.
- `POST /host/agent-sessions/{id}/agent-messaging/conf/adjourn` — chair only.
  Default leaves `dispatched` members to finish and parks the room in
  `adjourning`; `force: true` cancels their conversations, which revokes the
  delivery lease. Headless workers stop on renewal failure; already running
  interactive native work and committed side effects may continue.
- `POST /host/agent-sessions/{id}/agent-messaging/bind` — heartbeat/bind the
  native adapter with `binding_generation`, continuity, upstream session, and
  receive-capability state.
- `POST /host/agent-sessions/{id}/agent-messaging/deliveries/claim` — claim one
  delivery with an idempotent UUID and optional 0..25 second long poll.
  Only a lease is the claim UUID's final answer: a retry after a lost response
  returns the same delivery and never leases twice. A claim that leased nothing
  stores no answer under its UUID (its skip bookkeeping such as
  `quota_emulation_wait` or `adapter_upgrade_required` still commits), so the
  same UUID claims once something becomes eligible, within one long poll or on
  a later retry. The relay claim and the receiver's portal claim follow the
  same rule.
  Optional `informational_only: true` leaves work queued without spending a
  delivery attempt or bypassing FIFO; one-shot CLI readers use this mode.
  A current native receiver may provide `message_id` and `receiver_generation`
  to adopt that exact queued peer request/task during its current turn. This
  preserves FIFO, quota, expiry, conference and native ownership checks and
  refuses schedules, canceled work and any other in-flight delivery. It does not
  authorize concurrent accepted work. Acceptance
  still requires the normal durable acknowledgement with the original claim UUID.
  When such an explicit claim finds nothing, the answer is `{delivery: null,
  blocked}` if the server can name the reason; `blocked` is
  absent otherwise. `blocked.code` is one of
  `already_accepted` (this claim UUID's work is already accepted),
  `not_found` (no message with that id addressed to this agent), `not_queued`
  (with the target's `status` and `held_by_this_session`), `expired`,
  `canceled`, `connector_authority_revoked`, `ineligible_kind` (with `kind`),
  `quota_wait` and `retry_backoff` (each with `until`),
  `delivery_timing_unsupported`, `reboot_handoff_armed`, `held_delivery`
  (another delivery to this agent is leased, accepted or held for a reboot),
  `earlier_work` (earlier queued work comes first) or `earlier_delivery`
  (without smart queue, any earlier queued delivery), `fresh_start_waiting_idle`
  and `adapter_upgrade_required`. `already_accepted`, `held_delivery` and
  `earlier_*` add `blocking: {message_id, kind, work, status, delivery_class,
  held_by_this_session}`; it only ever names mail addressed to this agent.
  Diagnosis is advisory and changes no claim rule. A blocker that clears can
  be retried with the same claim UUID; `agent_accept` says so for
  `held_delivery`, `earlier_*`, `retry_backoff` and `reboot_handoff_armed` and
  renders each code as one concrete next step (for example `agent_listen` once for held information of this session,
  `agent_task_result` for held work).
- `POST /host/agent-sessions/{id}/agent-messaging/deliveries/{messageId}/renew`
  — validate the exact owned claim; grants are connection-owned and need no durable
  heartbeat renewal.
- `POST /host/agent-sessions/{id}/agent-messaging/deliveries/{messageId}/ack` —
  report `accepted`, `completed`, `retry`, `dead`, or `ambiguous` for the owned
  claim.

One outbound-only background relay is registered per host user, and only on a
persistent host (host daemon `resident_enabled`, or remote starts enabled and
not expired; `daemonResident()`). For any other host, register, heartbeat and
claim answer `503 agent_messaging_relay_not_persistent` (503 so a
worker backs off or exits instead of retrying fast), while
stop, renew, reply and ack stay open so in-flight work can finish and be
recorded. The daemon relay keeps its own remote-starts check (`daemonAccepting()`)
on register, heartbeat and claim: an idle daemon relay is
refused `403` as soon as the daemon is disabled or expired;
one with running sessions or leased/accepted peer work keeps both until it
drains, without new work. See
[host runtime policy](host-runtime-policy.md). Registration
uses normal host API-key/IP policy and returns a generation-fenced 15-minute
bearer; subsequent calls require `X-Agent-Relay-Token`. The relay never opens a
listener and never claims an address while its interactive, receive-capable
session is attached.

Daemon relays use the reserved `<username>:daemon` identity with authenticated
`host_daemon: true` capabilities. An accepted native child binds as the exact
unsuffixed service user; registration retains the message claim, relay generation,
host, target address and native transcript checks. Ordinary relays require an exact
username match and cannot acquire daemon semantics by adding the suffix.

- `POST /host/agent-relays/register` — register/replace the per-user relay and
  return its id, generation, token, expiry, and polling interval. A different
  instance while the previous one is attached answers `409
  agent_messaging_relay_attached`; while the previous generation still holds
  `leased`/`accepted`/`reboot_hold` work it answers `409
  agent_messaging_relay_uncertain` with `relay_id`, `generation` and
  `settles_after` in the error object (when owner maintenance settles the held
  `leased`/`accepted` work, see the acceptance rules below; `reboot_hold`
  follows its reboot handoff expiry).
- `POST /host/agent-relays/{id}/heartbeat` — renew relay heartbeat and token
  expiry. The token deadline is connection-derived:
  it is extended only while the relay holds its `relay` state-stream attachment
  (`control_state_protocol: 1`). A relay that only heartbeats over HTTP keeps the 15-minute deadline
  from registration; the response's `expires_at` does not advance, and the next
  call after it answers `401 agent_messaging_relay_expired`.
- `POST /host/agent-relays/{id}/stop` — stop the generation and erase its token.
- `POST /host/agent-relays/{id}/deliveries/claim` — long-poll for one eligible
  dormant address delivery. Empty polls wait for in-process message/admission events
  with a two-second fallback for external changes. Every request first runs its own
  authenticated claim. Later iterations for the same relay and token can share
  only a still-running empty-queue check at a common timer boundary. Completed
  results are discarded; work and errors go through each waiter's own fenced
  claim. Execution parallelism and
  the absolute long-poll deadline are unchanged. For dormant targets, certainly
  unpresented digest roots are canceled as tombstones and their unexpired batched
  originals restored without changing IDs, content or dispatch order. Live leases
  and accepted/presented/ambiguous groups are preserved; the target binding is
  checked again inside the recovery command.
- `POST /host/agent-relays/{id}/deliveries/{messageId}/renew` — extend the
  relay-owned lease.
- `POST /host/agent-relays/{id}/deliveries/{messageId}/reply` — atomically add
  the delivery reply while preserving claim and native-session continuity.
- `POST /host/agent-relays/{id}/deliveries/{messageId}/ack` — acknowledge the
  relay-owned delivery with the same outcome vocabulary as session delivery.

When a target becomes receive-ready again, valid waiting direct messages/replies
produce one bundled `presence_notice` per returning target session and currently
online sender session. Manual and automatic resumes count; receiver readiness,
not mere launch registration, triggers the notice. The notice includes the stable
address, current name, observation time and waiting message IDs in its content.
Queued and leased mail count; the resumed launch's already-accepted relay delivery
also counts because the worker accepts before launch. Other accepted, expired or
canceled work does not count. Offline senders at the return are not notified later.

Notices originate from the reserved Server address and are informational, with no
work contract or reply. `target_session_id` binds them to that one sender session;
ending/replacing it cancels outstanding notices before FIFO selection. Relays
cannot claim notices and admins cannot redrive them. Transport retries retain the
same notice ID; repeated receiver registration/heartbeats do not create duplicates.
Finish a notice with `agent_listen` once; never acknowledge it with another message.

Delivery is ordered at least once. A monotonic dispatch key and conversation
sequence provide per-target FIFO; a delayed retry remains head-of-line, and no
target may have more than one leased or accepted message. Claims and sender
`client_message_id` values are idempotent. Grants are connection-owned and are not
released by silence or timestamp expiry. Retries use
bounded exponential backoff, and the twelfth attempt is terminal `dead`.
Backoff fences the delivery path that failed, not the message: a live session's
claim ignores `next_attempt_at` on a row whose last delivery session was another
one or none (the relay's `native_session_busy` retries), so a returning session
is never held behind backoff it did not cause; its own retries keep theirs.
Messages are at most 32 KiB UTF-8. TTL defaults to 24 hours and accepts 60
seconds through seven days. Expired queued rows become `expired`. Connection-owned
held work is not released by TTL alone.

Acceptance is a deliberate uncertainty boundary: after the target has accepted
work, a lost completion acknowledgement or eligibility shutdown preserves an
uncertain outcome rather than replaying work automatically. Connection-owned work
retains its claim through
disconnect/restart until authoritative completion or explicit resolution.
Relay-held work is the bounded exception, because every relay worker process
registers with a new instance id and a successor never takes over its
predecessor's running work. Once the exact relay incarnation holding a `leased` or
`accepted` delivery has been detached for the owner reconnect grace (5 minutes,
measured from the later of its last attachment and owner start), or its relay
row/generation/instance no longer matches the lease, owner maintenance settles
that work with `last_error_code: relay_instance_lost`: `accepted` becomes
`ambiguous` and keeps its lease identity (it is never replayed); `leased` work,
which the relay acknowledges as accepted before it starts a native process,
returns to `queued` (or becomes `expired` past its TTL, or `dead` when attempts
are exhausted). A host-daemon session running that delivery is released as on
`peer_finished`.
The same settlement applies while the relay is still connected when its daemon keeps
reporting `POST /host/daemon/peer-finished` for a delivery that has no outcome five
minutes after the first report: the process is gone and will not report any more.
Session-held work follows the same rule. A connection-owned `leased` or
`accepted` delivery whose receiving session ended, vanished, or has been
detached for the reconnect grace is settled with `last_error_code:
session_holder_lost` (`accepted` → `ambiguous`, `leased` → `queued`). A session
resumed from the same transcript has its own lease identity and cannot
acknowledge its predecessor's receipts, so it does not defer settlement; without
this the stale row kept every later delivery to the address in flight forever.
Planned reboots move held work through `reboot_hold`, not this path.

A relay worker keeps the outcome of a finished run in a private journal until the
server has it, so a successor process of the same relay may still report it. `/reply`
and a terminal `/ack` (`completed`, `ambiguous`, `dead`) are accepted from a later
generation when the relay row and the original `claim_id` match and the message is
`accepted`, or `ambiguous` with `relay_instance_lost`. The message then ends as if the
worker had never stopped: the requester gets the one reply in the same conversation,
correcting the uncertain state. The same claim and body again return the stored
outcome; a different body is a conflict. Any other uncertain outcome stays as it is
(`agent_messaging_lease_lost`). If an operator redrove the message meanwhile, the
answer is `409 agent_message_replaced`: the report is kept under `task_results` of the
original message and as `agent_message.late_result` in the audit log, does not count as
its result, and must not be sent again.
Only an owner/admin may explicitly redrive a `dead` or `ambiguous` message; the
redrive is a new queued row and conversation sequence linked by
`redrive_of_message_id`, while the terminal original remains unchanged.

Message bodies and recorded delivery errors are secretbox-encrypted. Admin
address, conversation, and message listings return metadata only. Any active
authenticated admin role, including viewer/legacy read-only roles, may read
that metadata; every mutation and plaintext reveal requires `owner` or `admin`:

- `GET /admin/agent-messaging/state` — fleet state, eligible/live counts,
  queues, and all sixteen engine-direction summaries. Additive fields:
  `conversations` (every conversation not canceled; wake-up conversations are
  `active`, not `open`, so `open_conversations` leaves them out),
  `in_flight` (queued + leased + accepted + `reboot_hold`, the same statuses as
  the direction summaries' `pending`), `messages.reboot_hold`, and
  `needs_fresh_start` (dead or ambiguous work with `native_transcript_missing`,
  an ordinary work kind and no fresh-start grant yet: the one Messaging state
  only an operator can release, by approving a fresh start or discarding it).
- `POST /admin/agent-messaging/state` — toggle the default-off master switch.
- `GET /admin/agent-messaging` — SPA/JSON address inventory compatibility path.
- `GET /admin/agent-messaging/addresses` — address/host eligibility and queue
  depth without message content.
- `PATCH /admin/agent-messaging/addresses/{id}` — set or clear the unique
  human alias.
- `POST /admin/agent-messaging/addresses/{id}/enabled` — enable/disable one
  address; enabling rechecks every upstream gate.
- `GET /admin/agent-messaging/conversations` — metadata listing, optionally
  filtered by status and bounded to 1..500. Conversations with the reserved
  Server address (`agent:00000000-0000-4000-8000-000000000001`: Git Director,
  claim and room notices, publications) are left out unless
  `include_service=1`; `participant` keeps those where either side's launch
  name, alias, address or id contains the text (case-insensitive). External
  clients are ordinary participants and always listed. `status=open` also lists
  the wake-up conversations (`status: "active"`).
- `POST /admin/agent-messaging/conversations/{id}/cancel` — cancel an open
  conversation. `reason` follows the same 255-character limit.
- `GET /admin/agent-messaging/messages` — metadata-only listing, optionally
  filtered by conversation UUID/status and bounded to 1..500. Takes the same
  `include_service` and `participant` filters; a named `conversation_id` or
  `message_id` always includes service messages. `needs=fresh_start` narrows to
  the work counted by `needs_fresh_start` (and ignores nothing else). Each message
  carries two server verdicts: `redrivable` (the redrive route would accept it:
  dead or ambiguous, not a digest, presence notice or schedule, no connector
  grant, conversation still open) and `needs_fresh_start` (same rule as the count).
- `POST /admin/agent-messaging/messages/read` — the transcript read behind the
  console's **Messaging** page, *Conversations* and *Deliveries* (`agent_messaging.reveal_content`).
  Body `{conversation_id?, message_id?, status?, needs?, limit?, include_service?, participant?}`
  (strict; same selection as the metadata listing, newest first, 1..500). Each message carries its decoded
  `content` and its `task_results` (oldest first). One audit row
  `agent_messaging.messages.revealed` per read (scope and count, never plaintext),
  not broadcast; `Cache-Control: no-store`, `Pragma: no-cache`.
- `POST /admin/agent-messaging/messages/{id}/reveal` — explicit audited
  plaintext reveal of one message. Responses set `Cache-Control: no-store` and
  `Pragma: no-cache`, and reveal events are audit-only rather than broadcast.
- `POST /admin/agent-messaging/messages/{id}/redrive` — explicitly create a new
  delivery from a `dead` or `ambiguous` row.
There is no per-host gate: the fleet switch is the only switch, and an insecure
host is authorized per operation against its allowed window.

Disabling the fleet, an address, a host engine, or a host's active status
atomically cancels queued/leased work, marks accepted work ambiguous, cancels
affected conversations, revokes relays where applicable, and generation-fences
session bindings. A closed allowed window is deliberately not one of these: it
refuses calls with `agent_messaging_insecure_window_closed` and leaves the
queue to drain when the window reopens. Switching
the fleet off leaves the portal running: an open portal stream ends with its
generation, and the same process attaches again at once, without registering.
When the session's own host is inactive or expired, its bridge calls answer 403
`agent_bridge_host_inactive`; that is final for the session. A graceful session finish unbinds without deleting its stable
address, and the relay process handles SIGINT/SIGTERM by stopping its server
generation. Version 1 performs queue maintenance and state transitions only:
terminal messages, canceled conversations, dormant addresses, and their audit
history are retained; there is no automatic Agent Messaging history purge.

### Idle relay FIFO observation

An idle relay uses the same strict FIFO readiness predicate as its authoritative
claim, read from the owner's in-memory state. A due queued follower behind an
earlier queued message or accepted/leased/reboot-held work does not start a claim
command. Completion or the head becoming due makes normal delivery eligible on the
next observation. This observation caches no authorization or queue results.

Waiters sharing one credential join only an in-flight idle check on a 10-second
grid. After the last grid point before the request deadline they wait for that
deadline or a work event; they do not revert to faster polling. Every new request
performs its own admission check, and committed work wakes parked requests.

Idle coordination (resource claims, daemon heartbeats, queue expiry, companion
push) runs on owner RAM projections, change subscriptions and indexed deadlines,
without SQL idle checks, heartbeat checkpoints or periodic sweeps.


## Agent sessions

The console Agents page and paired Android devices provide operator chat. Shared `agent_portal.*`
capabilities, the saved switch and wrapper/Android contracts remain unchanged.
`/admin/agents` lists daemon (remote) sessions as ordinary rows of the one Agents list.
Remote start/continue/stop reuse the existing daemon endpoints; `/admin/agents?remote=<id>`
(and the older `/admin/clients?remote=<id>`) selects a daemon session and existing `?session=<id>` links resolve its native binding.
The Agent sessions master switch lives at `/admin/settings#agents`; its API is unchanged.

### Console chat additions

The web console's chat (`/admin/agents`) reads the same delivery and attention fields as the Android app.

- `GET /admin/agent-sessions` and `GET /admin/agent-sessions/{id}/events` carry the fields described under "Android companion" (owned control-plane path only): per session `liveness`, `needs_operator`, `active_turn_started_at`, `last_operator_message`; per `user_message` event `client_message_id` and `delivery`, plus the page's `deliveries[]`; send and answer responses carry `delivery`. `liveness: "sleeping"` is set on a Portal session bound to a resumable daemon session (idle or waiting, an agent address, an upstream session id, a startable host that offers the engine; `withSleepingLiveness` in `api/src/services/companion/remote.ts`, daemon sessions of every operator), so Overview, the Agents rail badge and Chatty's "Needs you" starter (`GET /admin/chatty/starters`, and Chatty's `agent_sessions_list`/`agent_session_read`) count the same listed rows as the Agents list. Stand-ins for unbound daemon sessions, folded earlier runs, plan mode and Continue still come from `/admin/host-daemons`. If the daemon read fails the rows keep their own `liveness`. Delivery states, terminal reasons and the live hints are specified once, in "Android companion".
- A viewer without `agent_portal.reveal_transcript` gets `GET /admin/agent-sessions` without question or notice text: `pending_prompt` is null, `notices` is empty, `attention` is `{since}` (plus `wait_reason: "approval"` for a terminal-approval wait) and `needs_operator` is reduced to `{kind, since, severity?, wait_reason?}` (the same redaction as the companion). `session_name` and `task_title` stay, as they always were part of this snapshot.
- `POST /admin/agent-sessions/{id}/messages/{messageId}/cancel` — `agent_portal.manage`; withdraws a message that is still `queued` (body `{}` or empty). Response and errors mirror `POST /companion/v1/agents/{id}/messages/{messageId}/cancel`: the message view with `status: "canceled"`, `terminal_reason: "withdrawn"` (delivery state `withdrawn`) and `already_canceled`; a repeat is 200 with `already_canceled: true`; a leased, accepted or finished message is 409 `agent_message_not_cancelable`; an unknown message or session is 404. Records the audit event `agent_portal.message.withdrawn` (not broadcast on the WebSocket; the portal's `agent_portal.sessions.changed` refreshes open consoles).
- `POST /admin/agent-sessions/{id}/notices/resolve` — `agent_portal.manage`; body `{notice_id, client_event_id}` (UUIDs, the event id is the idempotency key). The console's "Mark resolved" on a notice in the conversation: the same resolution as `POST /companion/v1/agents/{id}/notices/resolve`, an `attention_resolved` event "Marked resolved by the operator." with the resolving admin. The conversation offers it on a notice event while the session's `notices` still lists that notice; supervision notices also resolve by themselves once their incident is over (`docs/agent-supervisor.md`). An unknown notice or one of another conversation is 404.
- `POST /admin/agent-sessions/{id}/attention/dismiss` — `agent_portal.manage`; body `{event_cursor}`, the `attention.cursor` a session row carries for a terminal-approval wait. Answers `{dismissed}`: `false` when that cursor is no longer the open attention, so a late click never hides a newer one. An ordinary attention is refused (422), an unknown cursor is 404. It approves and denies nothing on the host (see *Native conversation activity*).
- `POST /admin/agent-sessions/{id}/important/acknowledge` — `agent_portal.manage`; body `{event_cursor}` (the important message's event cursor). The console's **Got it** on a message an agent sent with `important: true` (or a `severity`): writes one `important_acknowledged` event (`source: "portal"`, `payload: {event_cursor}`, client event ID `important-ack:<cursor>`) in the message's own session and returns it. Idempotent across retries, devices and users: a repeat returns the same event. A message outside the conversation is 404; a message that is not important is 422. Reading, opening or replying never acknowledges. The event is a receipt: hidden from the conversation, it leaves `last_event_at`, unread counts, the companion reply index and push untouched, and publishes `agent_portal.sessions.changed`. Clients draw an acknowledged message like any other with a muted "Important" marker.
- `GET /admin/agent-messaging/chats?view=live|history` adds, per room, `member_count`, `online_count`, `working_count` (absent when the activity source fails) and `last_event`, exactly as in "Rooms live view"; `last_event.snippet` needs `agent_messaging.reveal_content`. Without `view`, and with `view=active` or `all`, the output is unchanged (`/admin/agent-messaging`, agent bridges).

### Host registration and bridge

The wrapper creates a private directory for each launch under the host's temporary
directory. If the broker and receiver-owner socket paths cannot both fit within
the platform's Unix socket address limit there, it uses a private directory under
`/tmp`. The directory has mode `0700` and the broker removes it at shutdown.

- `GET /host/agent-portal/state` — host-authenticated master-switch probe.
- `POST /host/agent-sessions` — host-authenticated registration for an eligible interactive or human-started execute session. The wrapper retains the short-lived bridge bearer and gives the engine only a private Unix-socket path/session ID; inherited portal variables are scrubbed.
- `POST /host/agent-sessions/{id}/heartbeat` — scoped-bearer heartbeat/rolling expiry renewal. Transport presence is volatile owner state: a heartbeat renews it without a per-beat database write, and receiver and relay heartbeats follow the same rule. `relay_action=poll` opens/touches the instruction relay and `relay_action=close` closes it and cancels the instructions that still wait. One the agent was already offered stays `leased`, because its hand-over may have begun; a late receipt settles it. So `cxx portal leave`, which is how an agent acts on a close, does not cancel the instruction it is obeying.
- `POST /host/agent-sessions/{id}/events` — scoped-bearer idempotent safe event publish. The server forces `source=engine` and accepts only session-named/assistant/progress/waiting/terminal-block/attention/attention-resolved types; answerable waits require a stable prompt UUID. `attention_resolved` accepts only an optional `payload.summary` (trimmed and truncated to at most 1000 UTF-8 bytes; other payload fields are discarded) and withdraws the same session’s prior attention notice without answering a pending prompt or changing relay/session state. Like every safe event, it requires the session’s bridge bearer and a stable `client_event_id`; retry returns the original event cursor and cannot dismiss newer attention.
- `POST /host/agent-sessions/{id}/finish` — idempotent, atomic completed/failed event + terminal transition + pending-work cancellation; makes the session read-only.
- `POST /host/agent-sessions/{id}/commands/claim` — strict FIFO long poll with `{wait_seconds?: 0..25, claim_id: UUID}`. Repeating the same `claim_id` returns the same item without incrementing attempts. Another `claim_id` gets the item as a new attempt once the first offer has gone 30 seconds without an acceptance. An older offer or backoff always blocks newer work.
- `POST /host/agent-commands/{messageId}/ack` — explicit acceptance/retry acknowledgement. `cxx portal wait` does not acknowledge: the model issues `portal accept` only after it has received the structured instruction, so an unaccepted lease is redelivered. Accepted state and the visible `message_accepted` event commit in one transaction. Acceptance requires the current lease; an accepted receipt replays only for the same `lease_owner`, `accepted` outcome and normalized `upstream_id`. The stored owner remains receipt correlation after `lease_until` is cleared. A superseded claim or changed receipt returns `agent_message_lease_lost`; accepted rows from older releases without a retained owner cannot prove a replay and are rejected rather than restarted. `outcome: "undelivered"` is the receiver's report that it could not hand the instruction to the model; it is the only outcome that ends an accepted message (see "Agent snapshot and delivery").

Admin API:

All mutations below require an `owner` or `admin` role; authenticated viewers
may read state and users but cannot change rollout or identity state.

- `GET /admin/agent-portal/state` — switch, configuration, queue health, and dead-letter counts.
- `POST /admin/agent-portal/state` — toggle the global switch. Turning it off cancels queued operator input without replay and closes relays; an instruction that was already offered stays with its session.

## Provider quota recommendation

Pool scores include each account's quota reserve (*Account quota reserve*); the message names the raw usage and "fleet limit N% (R% reserved for the operator)".

`GET /admin/quota-mode` additionally returns `advice`; `POST /admin/quota-mode`
accepts the same object alongside the existing enforcement fields. Omission preserves
stored advice, so older admin clients do not reset it. Invalid input is rejected
before any quota setting is written. The object is stored atomically as JSON under
`versions.quota_advice`; no schema migration is required.

| Advice setting | Default | Accepted values |
| --- | --- | --- |
| `mode` | `ask` | `off`, `hint`, `ask` |
| `high_usage_percent` | 85 | Integer 1–100 |
| `projected_usage_percent` | 100 | Integer 100–500 |
| `min_pressure_gap` | 20 | Integer 1–100 |
| `max_age_minutes` | 30 | Integer 1–120 |
| `remember_day` | true | Boolean |

Auth retrieve/store and the auth block in `/sync/status` and `/sync/bootstrap`
include `quota_advice` with settings and a snapshot for each of `codex`,
`claude`, `grok` and `kimi`. Each snapshot contains host availability, status,
the original measurement time, the limit flag and the observed windows. Usage
is a whole percentage. Missing values stay null. Codex uses the active quota
lane, Claude its five-hour and seven-day windows, Grok its billing period, and
Kimi its reported five-hour, weekly and monthly windows. A known window length
enables projection. Monthly readings without a known length use absolute usage.
Grok and Kimi also return advice with their `POST /auth/sessions` grant, scoped
to the account actually leased. The comparison reads stored quota data.

For each valid measured window, pressure is the greater of
`100 * used / high_usage_percent` and `100 * projected / projected_usage_percent`.
Projection uses the observation time and requires at least five minutes and 1% of
the window to have elapsed. The provider's worst window determines its pressure;
a reported provider limit sets a floor of 100. An alternative qualifies only when
the current provider reaches 100, the alternative is below 100, and the difference
meets `min_pressure_gap`. The least-pressured eligible engine is recommended.
Missing, invalid or stale timestamps, invalid percentages and
passed/inconsistent resets prevent comparison. Unknown reset times permit only
absolute-usage comparison. Corrupt persisted settings disable advice.

Settings are central. Remembered selections are local to an OS user, orchestrator URL and invoking alias. `off` and `hint` never apply remembered selections. Advice does
not relax existing authentication, local credential handling or quota hard-fail.

`/auth` selects alternative quota advice from an enabled verified account of the correct engine. Current-engine telemetry stays bound to its requested account; disabled/unlimited advice skips alternative history reads. No provider refresh or account lease is acquired for advice.

**Pools.** When an engine has more than one account, its provider
object adds `pool: {bound_account_id, launch_account_id, headroom, accounts: [{id,
label, usable, score, short_used_percent, weekly_used_percent}]}`. A null score or
percentage means the account has no reading.

- `usable` means the account is enabled and verified.
- `headroom` is true when another usable account (other than the bound one) is
  below the policy ceiling. This is the rule `recommendation` uses, with an
  unmeasured account counting as unused. The ceiling is the quota limit, or
  `hard_ceiling` under automatic exhaust.
- `launch_account_id` is the account a new, unpinned launch would get under the
  current policy. Budget-blocked accounts are skipped while any other candidate
  is admitted.
- The alternative engine's windows are read from its `launch_account_id`.
- For a new recommendation, wrappers check the current engine’s pool first.
  A pool with headroom keeps the launch on that engine. Each alternative pool
  must also have headroom to qualify.
- Single-account engines omit `pool`.

### Quota pace

With a quota reserve an account counts up to `T - reserve_percent` (*Account quota reserve*); `accounts[].reserve_percent` says how much.

The owner worker `ops/quota-pace-worker.ts` answers, per engine and never across engines: at
the pool's current burn rate, routed expiring-first, how much quota expires unused at each
account's reset, and when does the pool run dry? The model is pure (`services/quota-pace.ts`);
`services/quota-pace/inputs.ts` gathers its inputs and `services/quota-pace/cache.ts` holds one
result per engine. Every reader below reads that cache; none computes, so the hot paths never
read history. There is no pacing math in the WebUI or the wrapper: both render server strings.

**Units and target.** Percentage points of each account's long window (weekly; Grok's current
weekly or monthly period, length from `period_starts_at`). The target `T` is the routing ceiling
`policyCeiling` (hard ceiling under automatic exhaust or reset_aware, otherwise
`quota_limit_percent`), not 100. Every account weighs 1 (unweighted points); plans of different
sizes only lower the confidence (`mixed_plans`).

**Counted accounts.** Enabled, verified, `refresh_state` not `login_required`, not unlimited, and
with a measured long window. A reading observed within 10 min is `fresh`; an older one whose
reset still lies ahead is `aged` and used as a lower bound. A long window whose reset passed with
no newer reading is counted as reset: 0 % used (full capacity) until the next reset of the same
length, with freshness `assumed_reset`, no `mark`, `cell` `assumed reset`, the reason
`assumed_reset` (low confidence) and the sentence naming it ("Private: assumed reset, not yet
read."). It adds capacity but no demand: what it burned before the reset either stopped or moved
to the measured accounts, and counting that history again would double it. The
forecast may assume; moving work may not: the switch policy keeps scoring that window as no
reading (`quotaWindowScore`). Every other account is listed under `excluded` with a reason
(`paused`, `removing`, `unverified`, `login_required`, `unlimited`, `no_reading`, and
`reset_passed` only when the window length is unknown so the next reset cannot be placed) and
never counts as unused or as full. Emulated windows are not
provider quota and play no part.

**Burn rate.** Codex and Claude keep change-point history: the worker reads the rows of the last
7 days (for the chart) plus the reading in force at their start (cold database), with the
account's newest RAM row merged in; the rate looks at the last 72 h of them and the reading
in force at that lookback start. Readings filed under the wrong account are dropped first: a reading
of an older window after a newer one, and a reading of another window between two readings of the
same window whose own window does not come back later. Rows are grouped by reset (resets within
10 min are one window); each window adds its signed steps, at least 0, a window that began inside
the lookback starting from 0. Each step weighs 2^(−age / 12 h), dated at the
reading that showed it, and the sum is divided by the weighted length of the covered span
(the pace half-life in `quota-pace.ts`: the forecast follows what happens now and lately, so a
burst after quiet days shows within hours and a burst days ago fades). Unweighted this is
max(0, last − its value at the lookback start) over the span's hours.
Without a reading at the lookback start the covered span runs from the first reading and must be
at least 2 h. Otherwise, and always for Grok and Kimi, the rate is the window average
u / hours since the window start, gated like the wrapper's projection (at least max(5 min, 1 %
of the window) elapsed). Pool demand `D` is the sum of the counted accounts' weighted rates
(nights included; `demand.basis: history_weighted`). The 60-minute rate of the same long windows, divided by the engine's live sessions,
is the per-agent rate behind the "about N more agents" figure; it is shown only with live
sessions, a recent rate and uniform plans.

**Simulation.** Event-driven fluid earliest-deadline-first from now to the horizon `H` (the
latest current long reset among counted accounts, at most 35 days): demand is spent on the
counted account with the earliest deadline that has capacity (`T − u`) and is not blocked by an
exhaustion marker. A marker that holds to the account's reset spends its window (capacity 0); a
shorter one blocks until it ends. At each reset what is left expires (`waste`) and the account
refills to `T`. Time with no capacity anywhere is `dry`. The band's floor is the smallest demand
that lets at most 0.5 point expire, its ceiling the largest that never runs dry, both by
bisection. The closed form of the ceiling (current capacity plus refills before each reset, over
the time to it) holds only when nothing expires at that rate; the bisection does not rely on it.

**Verdict.** `hot` when the pool runs dry for at least 1 h (immediate), left only once nothing
runs dry and `D ≤ 0.95 × ceiling`; `room` when the waste is at least max(10 points, 10 % of the
counted capacity), left below max(5, 5 %); `on_course` otherwise; `unknown` without a counted
account or a rate. A displayed verdict holds 15 min, except a move to `hot` or `unknown` and a
move away from `unknown`. After the hysteresis a dry verdict is split (operator decision D-17,
2026-12-14, `splitHot`): `hot` (Too hot) when the first dry span starts within 24 h or before the
engine's next weekly reset (the earliest current reset of a counted account, so nothing has
refilled before the pool runs out); `tight` (Tight) when it starts later, after an account has
refilled, and when the hysteresis holds the verdict with no dry span left. `tight` is held like
`hot`; `hot` steps down to `tight` only after the 15 min. The previous verdict lives in the owner's RAM (a restart starts from
the raw verdict). `confidence` is `low` with `reasons` (`partial_coverage`, `window_average`,
`mixed_plans`, `aged_with_sessions`, `assumed_reset`); it never changes the verdict. The model assumes
expiring-first routing; unless the policy is automatic reset_aware, `assumes_expiring_first` is
true and real losses will be higher.

**Worker.** Runs for every engine switched on fleet-wide that has an account. It watches
`versions`, `providerAccounts`, `authPayloads` and the four `*UsageSnapshots` tables (not
`providerAccountSessions`, to avoid lease churn); a change is picked up at most once a minute,
and otherwise it looks again after 5 min or a minute after the next reset, marker end or dry
boundary. It publishes the admin WebSocket event `quota.pace.updated {engine, verdict}` only
when the verdict or a rendered text changes.

`GET /admin/accounts/pace` — admin session, `auth.read_metadata`. Returns
`{computed_at, engines: {[engine]: EnginePace}}` without the chart (below); engines switched off
fleet-wide or without an account are omitted. A cold cache (right after boot) computes once. `EnginePace`:

```
{ engine, computed_at, horizon_until, target_percent, strategy, assumes_expiring_first,
  verdict: room|on_course|tight|hot|unknown, raw_verdict, verdict_since, confidence: normal|low, reasons[],
  demand: {per_hour, basis: history_weighted|history_24h|history_partial|window_average|null, recent_per_hour,
           active_sessions, per_agent_per_hour},
  band: {floor_per_hour, ceiling_per_hour, add_to_floor, add_to_ceiling, agents_to_floor, agents_to_ceiling} | null,
  waste: {total, by_account: [{account_id, points, at}]}, dry: [{from, until}],
  now: {with_room, counted, next_short_reset_at},
  accounts: [{account_id, label, mark: ahead|behind|on_pace|null, mark_text, cell, long, short,
              expiring_points, required_per_hour}],
  excluded: [{account_id, label, reason}],
  text: {headline, sentence, line, statusline, right_now, action} }
long/short (WindowPace): {used_percent, observed_at, freshness: fresh|aged|reset_passed|assumed_reset|unavailable,
  resets_at, starts_at, elapsed, expected, delta, rate_per_hour,
  rate_basis: history|history_partial|window_average|null, required_per_hour, projected_own, reaches_target_at}
```

`agents_to_floor` is `ceil((floor − demand) / per_agent)`, 0 once reached;
`agents_to_ceiling` is `floor((ceiling − demand) / per_agent)`, so a negative value is the
number of agents to stop to keep the pool from running dry. The hot sentence names a range
whose upper end is that value (`about 1-2 fewer agents` for -2); both are null without a per-agent rate.

`text.action` is the always-visible line of a dry forecast (`hot`, `tight`), and null otherwise:
the Claude banked-reset advice when one is worth spending now or in a window
(`Banked reset: <banked.line>`), else, for `hot`, the action `Run about N fewer agents.` from the
per-agent rate, else `Add an account or run fewer agents.` (`Stay below R points/h.` when demand is
not above the ceiling). `tight` refills before it runs dry, so it carries the same figures as a
fact, never an imperative (C1): `The pool lasts with about N fewer agents.`, else
`The pool does not last at this pace.` (`The pool lasts below R points/h.`). Its `sentence` and
`line` say `It lasts below` / `lasts below` where `hot` says `Stay below` / `stay below`.

`mark` compares the long window with linear pace `T × elapsed` (±5 points); under expiring-first
routing a late-reset account behind pace is intended, so the mark is descriptive only.
`accounts[].expiring_points`, `long.resets_at` and `required_per_hour` answer "what will expire
at this reset" for other consumers without re-deriving it. `cell` is at most 14 characters
(`on pace`, `ahead +5`, `behind -12`, `expires 48`); `text.statusline` at most 24
(`pool room +0.4/h`, `pool on course`, `pool tight -0.8/h`, `pool hot -0.8/h`, `pool ?`). All text is English, as in
the CLI.

Host payloads (cache only; omitted on a cold cache):

- `/auth` and `/sync/bootstrap` (`auth`): `quota_pool.pace: {verdict, headline, line, statusline,
  computed_at}` and `quota_pool.accounts[].pace` (the account's `cell`, or `not counted`).
- `GET /auth/accounts`: top-level `pace` with the same fields and `accounts[].pace`.
- `POST /claude/usage/report`: a stored report answers `{status: "ok", pace?: {statusline,
  computed_at}}`; ignored reports carry no `pace`.
- `quota_get` (`POST /host/agent-sessions/:id/agent-messaging/quota/get`): top-level
  `pace: {verdict, sentence, confidence, band: {floor_per_hour, ceiling_per_hour,
  demand_per_hour} | null, computed_at}` whenever cached, also for a single account. Advisory:
  `room` means fanning out work is fine, `hot` and `tight` mean defer optional fan-out. It never says pause;
  `recommendation` keeps that meaning.

#### Quota pace chart

`GET /admin/accounts/pace/chart` — admin session, `auth.read_metadata`. Returns
`{computed_at, engines: {[engine]: PaceChart}}` for the same engines as `/admin/accounts/pace`,
from the same cache entries: the worker builds the chart in the pass that computes the pace
(`services/quota-pace/chart.ts`), so no reader computes and `/admin/accounts/pace`, the host
payloads and `quota_get` never carry it. Its purpose is the at-a-glance view on Accounts: how
full each account is, when it resets, how full it is at the reset, and how long the pool lasts.

```
PaceChart: { engine, computed_at, from, until, target_percent, horizon_until, history: bool, demand_per_hour,
  accounts: [{account_id, label, slot, counted: bool, excluded_reason: <PaceExclusion>|null,
              freshness: <PaceFreshness>|null, observed_at,
              measured: [Point], forecast: [Point],
              resets: [{at, when: past|future, used_percent|null, lower_bound: bool,
                        expiring_points|null, assumed: bool}]}],
  average: {measured: [Point], forecast: [Point], measured_accounts, counted},
  dry: [{from, until, beyond_horizon: bool}],
  summary: [{text} | {at}] }
Point: {at, used, unobserved?: true}
```

- **Span and units.** `from` is 7 days before `computed_at`, `until` 7 days after. Every series is
  a polyline in used percent of the account's long window (weekly; Grok's reported period):
  linear between consecutive points, and a reset as two points at the same instant, the level held
  up to it and then 0. `slot` is the account's place by id among the engine's accounts (counted
  or not), so a colour stays with the account when another one drops out.
- **Measured** (left of now). Codex and Claude: the long window's change points of the last
  7 days, plus the reading in force at the start (quota history retention is 7 days by default,
  so the line may start later). Readings of an older window that arrive after a newer one (filed
  under the wrong account right after a switch) are skipped. A rise of at least 5 points after
  more than 30 min without a change point, and the hold from a reading older than 10 min to now,
  carry `unobserved: true`; the hold from the last reading to a reset is drawn as measured
  (unchanged readings are not stored, so the level held). Grok and Kimi store only the newest
  reading (`history: false`): their measured line is that reading held to now. More than 400
  points per account are thinned to the last point of each hour, keeping both points of a reset.
- **Forecast** (right of now). The pace simulation (same accounts, target, exhaustion markers
  and demand `D`, routed expiring-first) run on to `until`; before the first reset the line
  starts at the reading, so an account above the target or spent by a provider refusal keeps
  its reading. Up to `horizon_until` its waste and dry spans equal the pace's `waste` and `dry`;
  beyond it the refilled windows are run on at the same `D` (`beyond_horizon`). Empty without
  `D`. Accounts not counted (`excluded_reason`) have no forecast and no future resets.
- **Resets.** Past resets come from the readings: `used_percent` is the last reading before the
  reset (`lower_bound` when that reading was more than 10 min older), null when nothing was read
  in that window (also the start of a Grok or Kimi window); `assumed` marks the newest reset
  when nothing has been read since (the pace's `assumed_reset`). Future resets are the current
  reset and later ones one window length apart, with the forecast level before the reset.
  `expiring_points` is measured to the routing target `T`, like the pace's `waste`, not to 100:
  at T 95 a reset at 95 % expires nothing.
- **Average.** The mean of the counted accounts at the union of their points (both sides of
  every reset), over the span all of them cover: measured from the latest first reading among
  them, forecast from now to `until`.
- **Summary.** One sentence instead of the verdict words, from the pace's own `dry`, `waste` and
  `horizon_until`, with instants as `{at}` parts so the console renders them in local time:
  "Lasts until {at}, 9 h before Private resets." Without dry spans it says what goes unused
  ("Lasts through. 108% of one account will go unused, the first 23% on Bay at its reset {at}.";
  the percentages of several accounts add up) or that nothing does; a dry span only the longer run finds is added
  ("Kept up past the next resets, all accounts would be full {at}."). It names no rates: they are
  in the pace's `demand` and `band`. Not counted and assumed-reset accounts are named as in the
  pace sentence. Unknown pace: the pace sentence.

## Automatic receiver protocol

`POST /host/agent-sessions/{id}/receiver/register`,
`POST /host/agent-sessions/{id}/receiver/heartbeat`,
`POST /host/agent-sessions/{id}/receiver/stop`,
`POST /host/agent-sessions/{id}/receiver/ack`,
`POST /host/agent-sessions/{id}/receiver/status` and
`POST /host/agent-sessions/{id}/receiver/claim`
use `X-Agent-Bridge-Token`, the existing session/host/engine authorization, and the
applicable peer/portal switch. No host credential is sent to the model process.

- `register`: `{generation: UUID, protocol: "codex-queue-v1"|"claude-channel-v1"|"grok-acp-v1"|"kimi-hooks-v1", native_session_id}`;
  returns public `receiver` evidence and the connection's stored `sources`.
  Retrying a generation with a different native identity returns
  `receiver_registration_conflict`; enabling another source does not silently
  add it to an existing registration. A live owner cannot be
  replaced. Same-generation retries are idempotent.
  Optional `capabilities.claim_gate_v1: true` negotiates bounded claim-gate telemetry;
  the response echoes the connection's stored `capabilities.claim_gate_v1`.
- `heartbeat`, `stop`: `{generation}`, optionally `failure` on stop. Native health
  expires after 45 seconds and cannot be revived; reconnect with a new generation.
  A negotiated heartbeat may include `claim_gate: {state, seconds}`. `state` is
  `unknown|open|held_delivery|work_active|portal_pending|thread_active|thread_waiting|thread_other`;
  `seconds` is an integer from 0 through 604800, sampled at the heartbeat. Other
  fields and unbounded native status text are rejected. Omission clears prior
  gate evidence; a new generation starts without it. Stop/ack do not accept it.
- `claim`: `{generation, source: "peer"|"portal", claim_id: UUID}` returns an existing
  queue `delivery` (peer) or `message` (portal), possibly null. It never returns a probe.
  Queue transactions check generation again before leasing ordinary work; manual
  claims cannot race the automatic owner. Enabled sources need no model acknowledgment.
  Empty peer polls and presence-return checks read admission, binding, receiver
  health and queue absence from the control-plane owner's in-memory state, without
  SQL. Leasing a delivery, expiry and presence notices run as owner commands, which
  execute one at a time and keep the delivery fences.
  An empty claim is held for up to 8 seconds and answered again, once, as soon as a message, this session's portal, or a fleet switch event is published; otherwise it returns empty when the hold ends. Changes without an event (lease expiry, retry due) are seen on the next claim.
- `ack`: deprecated compatibility endpoint for already-delivered old probes. Requires
  a matching generation/source/nonce and delivered legacy probe on a healthy connection.
  Returns status without changing stored evidence, renewing health, or reviving a receiver.
- `status`: `{}` returns `receiver` with state, generation, native session ID,
  protocol, last native-health heartbeat, failure and per-source transport state.
  Legacy source `delivery_id`, `delivered_at`, `acknowledged_at`, and `latency_ms`
  fields remain present but null. No model-response proof is inferred from readiness.

A fresh negotiated receiver also exposes `claim_gate`,
`claim_gate_seconds`, `claim_gate_observed_at` and an explanatory `claim_gate_note`
through status, admin listings and `agent_list`. These describe the last 15-second
heartbeat snapshot; they do not renew independently or change transport readiness,
claim authorization or native scheduling. `thread_*` means the next delivery waits
for the native thread to become idle; `work_active` permits only informational
coordination while accepted work remains active. `unknown` is the initial snapshot
before a local gate has been observed. Failed, stale or unnegotiated receivers omit
gate evidence. A ready receiver with a closed gate can normally leave messages queued
at zero attempts; that is not proof of a stalled transport. Wrappers omit heartbeat
extensions when unsupported, and registration retries retain compatible older queue
capabilities before falling back to a legacy registration.

In connection ownership mode (`ownership_mode: "connection"`), `heartbeat_at` is the
durable registration instant and does not advance; the live receiver attachment is the
liveness proof. The receiver view therefore adds `connection_attached_at` (when the
current receiver connection attached, else null) and `connection_observed_at` (the
server's read time while that attachment is live, else null). `claim_gate_seconds`
there adds the time elapsed since the gate was reported over the connection.
`agent_list` and the host inventory also add `receiver.last_delivered_at`: the latest
`accepted_at` of a retained message delivered to the address's current session, or
null. It is actual delivery evidence, unlike the always-null legacy source fields.

`POST /admin/agent-sessions/:id/receiver/verify` remains the compatibility route for the
**Reconnect receiver** action, with existing operator/manage capability and origin
protections. They invalidate the generation and return `{reconnect_requested: true,
verification_requested: true}` (the second key is legacy). Reconnection is silent;
there is no manual chat probe. Ordinary session heartbeat does not renew receiver
health. Admin/peer/portal listings return the same public `receiver` evidence. `409 receiver_missing` is returned when the session has ended or has no receiver.

Portal maintenance expires open unanswered questions with a registered receiver
after its stop or 45 seconds without a fresh native-health heartbeat, including
when the wrapper's bridge heartbeat continues. It rechecks readiness inside the owner command
before expiring the prompt and incrementing its version. A recovered receiver,
an armed reboot handoff or a durable Companion Remote binding preserves the
question. This cleanup leaves the session and classified notices intact and runs
on the next maintenance sweep, not at the exact instant of process loss.

The private local broker additionally implements `receiver/native`, used only by
the Claude SessionStart hook and adapter to exchange actual native identity; it is
not an HTTP API route. All local receiver operations require the signed
`agent_messaging.receiver_enabled` grant.

## Provider accounts and launch reservations

Operator-consolidated duplicate account IDs remain same-engine compatibility aliases: auth/bootstrap, launch reservations and Claude usage reports resolve them to the surviving account, including for existing live session IDs. Aliases never appear as separate available accounts.

ChatGPT (`codex`) and Claude (`claude`) have independent account pools. Provider identities identify accounts;
access/refresh fingerprints identify credentials and login lineage, not distinct subscriptions. Migrated
identities are recovered from their canonical head when `identity_key` is unset. Fresh opaque tokens reuse the
sole non-retired engine account or their explicit session/host assignment. A distinct Claude identity can
enroll another account automatically on a secure host; this is a deliberate Claude-only delta, not a gap.
Codex, Grok and Kimi follow the stricter rule: a host sync never enrolls a new identity (secure host 409
`account_enroll_required`, insecure host 403 `account_enroll_insecure_host`; `/sync/bootstrap` then serves the
assigned account), only `enroll: true` (`cdx|cgx|ckx accounts add`), `POST /admin/accounts` or a seed command
does; the first account of an empty pool still enrolls. A removed identity stays removed for host uploads (409
`account_removed`) until an explicit enrolment. Identity keys: Codex
`sha256(codex:<account_id>[:<chatgpt_user_id>])` (one ChatGPT workspace seat; an account still keyed by
`account_id` alone is upgraded once on its next upload, never split), Grok `sha256(grok:<user_id>)`, Kimi
`sha256(kimi:<oauth_host>:<user_id>)` from `GET {base_url}/me` (bearer only, official region pairs only, 5 s
timeout, cached like the Claude profile lookup; while it is unavailable every Kimi login of a non-empty pool,
a sole account included, and every enrolment gets the retryable 503 `account_identity_unavailable` with
`Retry-After`, audited `refused`, because Kimi hosts upload only logins, never rotations; the server-owned
refresh writes its account directly and is unaffected). Unattributable logins in a pool of two or more are
refused instead of overwriting an account. A Grok login without `user_id` is refused with 409
`account_identity_missing` (not retryable; nothing is stored) whenever the pool already has an attributed
account or the login is an enrolment next to an existing account; it is never filed under the sole account. An
operator naming the account (`POST /admin/accounts/:id/credentials`) and a pool of unattributed legacy
accounts keep the rules above. Additional opaque accounts require explicit `POST /admin/accounts` or an
untargeted seed command. With multiple accounts, an unassigned opaque upload returns HTTP 409
`account_assignment_required` without creating an account. Replacing a known account can explicitly supply
`account_id`; known cross-account identity/lineage conflicts remain HTTP 409 `account_identity_mismatch`.
Existing runner validation, quarantine, generation/CAS, replay protection and secretbox encryption apply
within each account.

- `GET /admin/accounts` — session-gated metadata list: `accounts[]` with `id`, `engine`, `label`, lifecycle state, verification verdict/reason/time, generation, normalized short/weekly quota percentages, reset times, observation time/staleness, and active host sessions (`sessions[]` with `host_id`, `expires_at`, `scope_id`, `binding_generation`, `desired_account_id`, `since` (when the session started) and `host_reported_at` (Claude: the host's last usage report, `claude_usage_host_reported_<host id>`, written by `POST /claude/usage/report` for every report with a current window, whatever the pool keeps, at most every 15 minutes; `null` without one). A Claude session that has run for 2 hours on a host with no report since it started, while no reading of the account arrived in that time, names its host on the row (`usageSilent` in `account-view.ts`, 2026-12-15); an idle session on a host that reported after its start is not silent). `quota_exhausted` is the provider's refusal marker (`at`, `until`, `window`: `short`, `long` or null, `source`); the row reads "At limit · back <time>" while it holds. Never returns credential bytes or provider identity fingerprints. The same URL serves the Accounts SPA for HTML navigation. Every row carries `pool: {score, used, reserve_percent, short, weekly, usable, emulation_blocked}`, computed by the same rule as the live-switching pool (`poolPosition` in `account-switch.ts`): `short` and `weekly` are the windows as scored (`null` once their reset has passed or without a reading), `used` is their maximum and `score` is `used` plus the account's quota reserve (`reserve_percent`, at most 100; see *Account quota reserve* below), so without a reserve both are equal; `0` for an unlimited account, `100` when an emulated budget blocks it or the provider has refused the account with its usage limit (`exhausted_until`, see *Provider usage-limit refusals and continuing on another account*) and `null` without a reading; `usable` means enabled with a verified head (an account whose head pointer is empty is not usable, while the row itself shows its newest credential's verdict). The console judges an engine with more than one usable account as a pool: its accounts at 80% or more count as "near quota" (Overview Needs you, Accounts and Engines totals) only when no usable account of that engine is below 80% or still unmeasured. Single-account engines keep the per-account rule. The Overview's *Usage* shows each engine as one row whose bars average `short`/`weekly` over the usable accounts reporting them; the heading of an account list names the same average.

  **Login health.** Every row also carries, server-derived (`api/src/services/account-login-health.ts`, `account-proof.ts`):

  | Field | Meaning |
  | --- | --- |
  | `login_health` | `ok`, `unchecked`, `rejected`, `failed` or `pending`; first match wins: `rejected` when only a new sign-in helps (`refresh_state: "login_required"` from a host's `rejected_canonical` report or the Grok/Kimi central refresh, or `refresh_expires_at` in the past); `failed` for any other failed verification; `pending` without a head or a verified head; `ok` when `proven`, or verified with an unexpired access token and a check no older than the verification worker's longest re-check interval (`AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS`, default 6 h) plus 15 minutes; otherwise `unchecked` (verified, but the access token expired, or an OAuth head's expiry is unknown, or nothing checked it for too long). |
  | `proven`, `proof_gap` | The switch-target predicate `accountProof` (enabled, verified, access valid ≥ 15 min, checked ≤ 30 min ago, not `login_required`) and why it fails (`account_unusable`, `not_verified`, `login_required`, `access_expired`, `check_stale`, `never_checked`; `null` when proven). An OAuth head without a known access expiry is never proven. |
  | `renewal` | The server's planned renewal of a resting Claude/Codex login, or `null` (2026-12-15; see *Account switch safety → Planned renewal*): `{state: scheduled|overdue|failed, due_at, failure: {code, at, reason, attempts} | null}`. `due_at` is the earliest moment the server spends the refresh token (`access_expires_at` - 60 min). |
  | `login_checked_at` | Same as `verification_checked_at`: the last runner probe or provider-accepted gateway traffic. |
  | `login_rejected_at`, `login_rejected_host` | For a host-reported Claude refresh rejection: when it was recorded and the reporting host's FQDN; `null` otherwise. |
  | `access_expires_at`, `refresh_expires_at`, `last_refresh` | The head's credential metadata for every engine and state (`null` when unknown; API keys have no expiry). Codex access expiry comes from the access JWT `exp`. |
  | `provider_email` | The provider's e-mail for the login even when the label is custom: `provider_accounts.provider_email` (Claude/Kimi profile lookup, written at the next upload whose lookup names one), else the Codex id-token `email`, else the label when it is an address; `null` when unknown. `email` carries the same value. |

  The console never shows a green/OK state unless `login_health` is `ok`.

  Codex and Claude usage also include nullable `short_limit_seconds` and
  `weekly_limit_seconds`. Codex readings, durations and resets are projected
  together from the latest successful account snapshot, by duration rather than
  primary/secondary slot: below seven days is short, at least seven days is
  weekly. Missing readings remain null, including in weekly-only snapshots;
  zero is a valid reading. Claude durations are 18000/604800 seconds when the
  corresponding reading exists.
  Claude usage also carries `source` (`statusline`, or `server_read` for the
  server's own read after a reset) and `server_read: {outcome, at, reason} | null`,
  the server's last read while it still concerns the newest reading (so a
  successful read shows as `source: server_read` with `server_read: null`, and a
  failed one names why: `no_window`, `access_expired`, `no_credentials`,
  `rejected`, `unavailable`).
- `POST /admin/accounts` — `{engine, payload, label?}`; `payload` is auth JSON text or a Claude API key. Live-validates enrollment and returns account ID and verdict metadata.
- `PATCH /admin/accounts/:id` — `{label?, state?: "enabled"|"paused", reserve_percent?: 0-50, cvp_verified?: boolean}` → `{status, state, state_changed, reserve_percent, reserve_changed, cvp_verified, cvp_changed}`. `cvp_verified` (Claude only; 422 `validation_failed` `param: cvp_verified` elsewhere) marks an account verified in Anthropic's Cyber Verification Program, which opens the Claude Mythos models (`docs/interface-clx.md` → *Mythos for CVP-verified accounts*); it is the operator's fallback: while Anthropic's model list decided for the account's current head ([Claude model list](#claude-model-list-automatic-cvp-detection)), a contrary value is 409 `cvp_detected`. A real change is audited as `provider_account.cvp_changed` `{engine, account_id, from, to, actor, source: "operator"|"model_list"}`, published on `accounts.updated` (with `cvp_verified`) and `settings.changed` `{key: "model_entitlements"}`, and followed by a policy pass. `GET /admin/accounts` rows carry `cvp_verified` (false for other engines), Claude rows `cvp_detection` (the decisive model-list reading for the current head, or null), and each listed lease its reported `model` (null when unknown); host-facing pool accounts (`GET /auth/accounts`, `quota_pool`) carry `cvp_verified: true` only when set. A changed `reserve_percent` is audited as `provider_account.reserve_changed` `{engine, account_id, from, to, actor}`, published on `accounts.updated`, followed by a policy pass and recomputes the engine's quota pace. Paused accounts accept same-account refreshes for existing sessions but receive no new scopes. Every request is audited as `account.updated` (with `actor`); a real state change additionally as `provider_account.state_changed` `{engine, account_id, from, to, actor}` in the same write (a repeat or a rename writes none), and is followed by a policy pass: running scopes on a paused account move to a proven account at once (`unusable`, any policy mode; *Account switch safety*). `DELETE` (state `removing`) does the same.
- `POST /admin/accounts/:id/credentials` — `{payload}`; validates replacement for the specified engine/account. Known different account identities cannot overwrite it.
- `POST /admin/accounts/:id/verify` — a real live check, answering `{account_id, verification_state, reason,
  probe, live_check: {ok, code, reason}, usage: {outcome, reason}}`. An enabled account goes through
  `proveAccountLive` with `allowSpend` (an expired Claude/Codex access token is refreshed only when that is
  spend-safe, *Refresh spend*), budget 25 s; `live_check.code` is the live-proof code (`proven`, `rejected`,
  `login_required`, `unverifiable`, `rotated_elsewhere`, `unavailable`, `no_credentials`, `account_unusable`).
  A paused account or a quarantined candidate gets the runner probe of its head (no spend) and
  `proven`/`rejected`/`unavailable`. `verification_state` is the head's verdict afterwards. The check of an
  enabled account is followed by an immediate quota read of that account (`usage.outcome`: `read`, `skipped`
  with the reason nothing was asked — e.g. `access_expired`, `backoff`, `not_eligible` — or `failed` with the
  provider's error code); it is skipped (`login_not_usable`) when the live check says `rejected`,
  `login_required`, `no_credentials` or `account_unusable`, and a paused or quarantined account answers
  `skipped`/`not_enabled`. A usage failure never changes the verify answer; `accounts.updated` is published
  after the read. See *Claude usage read after a reset* → *On demand* for Claude.
- `DELETE /admin/accounts/:id` — stops new assignments immediately (`removing`); after sessions release (or legacy timed grants expire), clears encrypted payload bodies and auth entries and retains an identity tombstone (`removed`). For Claude the tombstone keeps the account removed: a host that still holds the login gets 409 `account_removed` on `POST /auth` `command=store` (its local credentials stay untouched; nothing is enrolled), and `/sync/bootstrap` rejects the candidate and serves the launch its assigned account as for any rejected candidate. Only an explicit enrollment (`enroll: true` from `clx accounts add`, `POST /admin/accounts`, an untargeted seed command) or an operator replacement on another account releases the tombstone's identity.
- `POST /auth/sessions` — host-key/IP/security gated `{engine, scope_id, session_id, account_id?, ownership_mode?, model?}`. IDs are opaque strings of 16–64 characters; `scope_id` represents the native auth directory. Returns `ownership_mode` plus verified `auth`, `account_id`, `account_label`, `session_id`, `expires_at`, `canonical_digest`, `canonical_last_refresh` and existing quota controls. Omitting `ownership_mode` selects renewable timed ownership for legacy clients; `connection` explicitly opts into provider-stream ownership. Retries preserve the mode of the existing grant. Retries with one session ID are idempotent. An optional account ID supports retaining an already active native child, rather than a user pin. The initial Grok access projection uses this freshly acquired, unexpired host/account grant before its provider stream is attached; this bootstrap allowance is server-internal and does not authorize reactive renewal without a live connection.
- `POST /auth/sessions/heartbeat` — `{engine, session_id}` validates a connection-owned reservation from RAM
  without a durable renewal. Negotiated clients stop this polling after authenticated connection ownership is
  confirmed. For legacy timed reservations only, it extends a live, host-owned lease by five minutes;
  expired/foreign sessions are rejected with 404. Claude: an optional `model` is recorded like the acquire's (below). Wrappers heartbeat every 90 s and answer a 404 (a host that
  slept past the TTL) by re-reserving the same `session_id` through `POST /auth/sessions` with their
  `scope_id` and bound `account_id` (also `ownership_mode: "connection"` where the lease was
  connection-owned), discarding the returned auth; a lease landing on another account is released and retried
  on the next tick. Paused, unverified, or removed accounts refuse the re-reservation. A connection-owned
  Claude reservation of a host that has had neither a provider attachment nor a heartbeat for five minutes is
  removed by the account policy worker (every 60 s while Claude reservations exist): a wrapper that was
  killed, or whose host went down, never releases, and its reservation would keep pinning the scope to its
  account. Only a reservation whose holder has sent a heartbeat to this owner process is removed that way. The
  heartbeat of a connection-owned reservation comes from the switch supervisor, which also answers the 404
  above by re-reserving, so a suspended laptop recovers; a Claude wrapper without that supervisor only redials
  its attachment and would run on without a reservation, its token uploads refused with `404`. Its reservation
  therefore stays until release, as do those the owner has not heard from since its start. Absence is counted
  in memory from the owner's start, never from a stored timestamp. Other engines keep their connection-owned
  reservations until release, because their wrappers do not re-reserve, and internal reservations (host 0) end
  with their task. Reservations of a deleted host are removed in the same pass, for every engine (the table
  has no foreign key to `hosts`). A Kimi heartbeat whose account was removed after the lease was renewed
  answers 200 with `refresh_state: "account_removed"` and without the credential fields instead of failing in
  the refresher; any other refresher error still fails it.
- `POST /auth/sessions/release` — `{engine, session_id}` idempotently releases that host's reservation and drains pending removal.

Admin mutations require `auth.manage`; listing requires `auth.metadata.read`. All host routes retain the API kill switch, engine membership, host/IP authentication and insecure credential-distribution window. `/auth` and `/sync/bootstrap` accept `account_id` and advertise `account_pool: true`; returned digests, generations, verdicts and quota readings belong to that account. `/claude/usage/report` accepts `account_id` and `session_id` and files the reading by the reporting host's live lease; a binding that does not match is not an error but `200 {status:"ignored"}` with a `reason`.

Before a launch reservation, a host's saved account ID is a discovery hint: a recognized login for another provider identity enrolls or refreshes that identity instead of overwriting the saved account. Active session IDs and explicit admin replacement targets remain strict. Opaque Claude refreshes without a different recognized identity retain the saved account.

Selection runs once per native CLI launch. It prefers verified enabled accounts with lower short/weekly utilization below the configured quota threshold; readings within five percentage points share assignments by active session count, then least recent selection. Unknown/reset accounts get bounded trials to obtain usage. Stale utilization stays conservative until its reset; reset windows become unknown rather than fabricated zero usage. Active sessions retain their account, including overlapping launches sharing native files. If all known quotas are exhausted, existing hard-fail/warn and VIP behavior still governs the selected account. There is no cross-engine fallback or manual host pinning.


### Account quota reserve

Claude and ChatGPT share one subscription quota between the provider's web chat and coding. `provider_accounts.reserve_percent` (0-50, default 0, every engine) is the share of an account's quota the fleet leaves for the operator: it is added to the account's pool score (`reservedScore`/`accountScore` in `account-selection.ts`, the one rule `poolPosition` and the owner acquire `ownedPoolPosition` all score with), so every ceiling comparison stops that many points earlier. A reserve of 0 changes nothing. Unlimited (PayG) accounts have no reserve; an unknown score stays unknown.

**Release before the reset** (operator decision 2026-12-19): reserve the operator has not used by the end of a week would expire unused. Within the engine policy's `reserve_release_hours` (default 24, 0 off) of an account's proven weekly reset (`weeklyDeadline`: a reset on record, in the future, at most 8 days away; never a guess, a passed reset or a monthly Grok period) the reserve that counts shrinks linearly to its floor: `floor + ceil((reserve - floor) × time left / window)`, whole points, never below the linear share. The floor (operator decision 2026-12-20) is `min(reserve, reserve_floor_percent)` of the same policy (0–20, default 3): the part of a reserve the release never frees, so the web chat keeps working to the end of the week; a reserve at or below the floor is never released, and a floor of 0 releases down to 0. A 15 % reserve with 24 h and the default floor counts 9 % twelve hours before the reset and 4 % in the last 96 minutes (3 + ceil(12 × 0.067); it is 3 only at the reset itself, which is no proven deadline any more); without a floor it counts 8 % and 1 %. `releasedReserve` in `account-selection.ts` is the one rule (`reserveFloorOf` the floor); `effectiveReserve` applies it after overdrive (an active overdrive drain still makes it 0). Every reader below scores the released value: the owner pool (`ownedPoolPosition`), `poolPosition` (console, companion, live switching), the policy's drain ceiling (with the drain's `long_resets_at` as the reset), `quotaSnapshot` (QUOTA/1 text, `/auth` `quota_limit_percent`, reset recovery) and the server-side lease (`readAccountReserve`). Rows carry `reserve_releasing: true` (top level and in `pool`) while `pool.reserve_percent` is below the configured `reserve_percent`. The policy worker re-ranks every minute while a pool exists, so each freed point takes effect within a minute; there is no separate timer. Codex picks the raised limit up at its next `/auth` retrieve.

| Where | Effect |
| --- | --- |
| Launch selection (`/auth`, owner acquire) | Ranks and filters by the reserved score. A soft `accounts use` preference applies only while the preferred account is below its ceiling with the reserve added; an explicit `account_id` pin is not reduced. |
| `/auth` `quota_limit_percent` | Per account: `max(50, limit - reserve)` for the account the response serves (the same for every server-side run, `server-account-lease.ts`, under `quota_hard_fail`). Only Codex hard-stops on it (`quota_hard_fail`); the other wrappers use it for warnings. |
| Live switching (`account_switch`, policy passes) | The policy moves a running scope off an account at its reserve like off one at its ceiling. An agent switch (`reason: agent`) onto an account at its reserve is refused 409 `account_switch_target_reserved` (`extra.reserve_percent`). An operator's explicit switch (admin/host, `account_id`) may spend the reserve; the answer and the `provider_account.switch_requested` audit carry `spends_reserve: true`. |
| Drains | `drainMaxTarget` and `drainHandover` subtract the reserve (a Claude drain to 100 stops at `100 - reserve`); a drain whose maximum would fall below 50 is refused 409 `account_drain_reserve`. `drain_max_percent` is per row; `drain_ceiling_percent` stays the engine's hand-over ceiling. **Overdrive**: a drain started or changed with `overdrive: true` may go into the reserve, up to `drain_overdrive_max_percent` (the maximum without it; null for an account without a reserve). While that drain is `active` the reserve counts as 0 everywhere it is scored: the live pool, owner launch selection, the policy's drain ceiling, quota recovery and the console (`effectiveReserve` in `account-drain/store.ts`, the one resolver). Rows say `reserve_suspended: true`, `pool.reserve_percent` is 0 and `reserve_percent` keeps the configured value. The reserve applies again the moment the drain is returning, stopped, superseded or ended. A target past the reserve without overdrive is refused 422 with `extra.overdrive_max`. An auto-drain never sets it. All engines. **Release**: while the policy releases reserves (`reserve_release_hours` > 0) an auto-drain aims at the engine's maximum less the floor (`100 - min(reserve, reserve_floor_percent)`, 97 with the default) without overdrive; the reserve that counts still bounds it, and a drain that reaches the point where the shrinking reserve begins waits there (it does not end `target_reached`) until the account's raw weekly reading reaches its target. A reserve at or below the floor is never released, so its drain ends at `100 - reserve`. With the release off an auto-drain's target is `100 - reserve`, as before. Overdrive ignores the floor: it is the operator's explicit choice to spend the whole reserve. |
| Quota pace | Each account counts up to its own target `T - reserve` (capacity, required rate, waste, chart); `accounts[].reserve_percent` is listed. The reserve is neither capacity nor points that expire unused. The pace keeps the configured reserve also inside the release window (conservative: released points are spent by the end-of-week drain, not planned as capacity). |
| Reset recovery | `quotaResumeGate` treats a window at 100 with the reserve added as still blocking, so a resume never spends the reserve. |
| Emulated gateways and server runner work | The run leases an account from the pool (`server-account-lease.ts`), which skips an account at its reserve. Only when every account is at its reserve is the request refused 429 `quota_reserve` (`rate_limit_error` in each surface's envelope; `extra: {account_id, reserve_percent, resets_at?}`, `Retry-After` when the reset is known) by `assertQuotaReserve` (`account-reserve.ts`). Upstream sources forward with provider keys and are unaffected. |
| Agent and console text | Usage is always the raw figure (`pool.used`), followed by "fleet limit N% (R% reserved for the operator)" in pool recommendations. The console reads the neutral row word **Reserve** (not Cooldown) when only the reserve puts an account at its ceiling and marks `100 - reserve` on the usage meters. A reserve never creates an Overview Needs-you row. |

Engine parity: the field and the scoring apply to Codex, Claude, Grok and Kimi alike. Deltas: only Codex hard-stops on the lowered `/auth` limit; the lowered limit never goes below the `quota_limit_percent` floor of 50. The Go wrapper's pool view (`cxx accounts`, doctor, quota advice) still shows `score`, which with a reserve includes it, and its doctor compares that score with the per-account lowered `quota_limit_percent`, counting the reserve twice in that one warning (display only; open).

### Console provider sign-in

Accounts → "Sign in here" (the first method tab of the shared auth panel)
signs a provider account in without a host: the server runs the vendor's own
CLI login in the `auth-login` sidecar (`runner/login_app.py`,
[auth-runner.md](auth-runner.md#auth-login-sidecar)), the operator finishes it
in their browser, and the resulting credential is stored through the pooled
canonical store exactly like an admin upload: live runner verification,
identity matching, quarantine and generation/CAS all apply. Nothing is
re-implemented under the vendors' OAuth client IDs.

Engines: **Claude** (`claude auth login --claudeai [--email]`, the operator
pastes the code the sign-in page shows) and **Codex** (`codex login
--device-auth`, the operator enters a one-time code). **Grok** and **Kimi**
report `available: false`, `reason: "not_available_yet"` until an attended
console login has been observed (`docs/engine-parity.md`); Upload and the
one-time command remain their paths.

Routes (admin session; every response carries `Cache-Control: no-store`):

| Route | Capability | Body | Answer |
|---|---|---|---|
| `GET /admin/accounts/logins` | `auth.read_metadata` | — | `LoginOverview` |
| `POST /admin/accounts/logins` | `auth.login` | `{mode: "renew", account_id, login_hint?}` or `{mode: "add", engine, label?, login_hint?}` | HTTP 201 `LoginAttempt` |
| `GET /admin/accounts/logins/:id` | `auth.login` | — | `LoginAttempt` (starter only) |
| `POST /admin/accounts/logins/:id/code` | `auth.login` | `{code}` | `LoginAttempt` (starter only) |
| `POST /admin/accounts/logins/:id/retry` | `auth.login` | — | `LoginAttempt` (starter only) |
| `DELETE /admin/accounts/logins/:id` | `auth.login` | — | `LoginAttempt` (any holder) |

`auth.login` is held by `owner`, `admin` and `fleet_operator` and is on the
always-enforced list (`api/src/security/authorization-mode.ts`), so
`compatible` authorization does not relax it.

`LoginOverview`:

```json
{
  "service": { "configured": true, "reachable": true },
  "engines": {
    "codex":  { "available": true,  "reason": null, "cli_version": "0.172.0" },
    "claude": { "available": true,  "reason": null, "cli_version": "2.1.332" },
    "grok":   { "available": false, "reason": "not_available_yet", "cli_version": "1.0.100" },
    "kimi":   { "available": false, "reason": "not_available_yet", "cli_version": "2.9.0" }
  },
  "limits": { "max_open_attempts": 4 },
  "attempts": [
    { "attempt_id": "…", "mode": "renew", "engine": "claude", "account_id": 3,
      "state": "awaiting_user", "created_at": "…", "updated_at": "…",
      "mine": true, "failure_code": null }
  ]
}
```

`reason` is one of `not_available_yet` (Grok, Kimi), `service_unavailable`
(no `AUTH_LOGIN_URL`/`AUTH_LOGIN_SHARED_SECRET`, or the sidecar does not
answer), `cli_missing` (the sidecar image lacks the CLI) or `engine_disabled`
(the engine master switch is off), or `null` when available. The list carries
no sign-in URL or code; `mine` marks the caller's own attempts.

`LoginAttempt`:

```json
{
  "attempt_id": "3f9a0c1d2e4b-6c1f…",
  "mode": "renew",
  "engine": "claude",
  "account_id": 3,
  "account_label": "ops@example.com",
  "state": "awaiting_user",
  "created_at": "2026-11-28T20:00:00.000Z",
  "updated_at": "2026-11-28T20:00:01.000Z",
  "deadline_at": "2026-11-28T20:15:00Z",
  "retry_until": null,
  "sign_in": {
    "url": "https://claude.ai/oauth/authorize?z-…",
    "user_code": null,
    "needs_code": true,
    "code_expires_at": null,
    "login_hint": "ops@example.com"
  },
  "input_error": null,
  "failure": null,
  "result": null,
  "transcript": ["Opening browser to sign in…", "If the browser didn't open, visit:", "https://claude.ai/oauth/authorize?z-…", "Paste code here if prompted >"]
}
```

- `state`: `starting` → `awaiting_user` → `verifying` → `stored`, or one of
  `failed`, `expired`, `cancelled`, `interrupted`. `verifying` covers the
  provider exchange after a pasted code, the collect and the store with its
  live runner probe. Success is `stored` only: the store answered
  `status: "updated"`, `candidate_result: "accepted"` and
  `verification_state: "verified"`; code acceptance alone is not success.
- `sign_in` is present only in `awaiting_user`. Claude: `needs_code: true`,
  `user_code: null`, `url` on `https://claude.ai/oauth/authorize` (or
  `https://platform.claude.com/oauth/authorize`), `login_hint` the address
  passed as `--email` (the `login_hint` body field, else a renewed account's
  label when it is an email address). Codex: `needs_code: false`, `url`
  `https://auth.openai.com/codex/device`, `user_code` like `ABCD-EF123`,
  `code_expires_at` from the CLI's "expires in 15 minutes". The sidecar only
  emits URLs on the engine's allowlist; anything else fails the attempt.
- `deadline_at`: the operator has 15 minutes from the start; then `expired`.
- `input_error: {code: "code_rejected", message}`: the Claude CLI refused the
  shape of a pasted line (for example a code without its `#…` part) and keeps
  waiting, so the operator pastes again in place. A code the provider refuses
  ends the CLI instead: `failed` with `code_rejected` (not retryable; start a
  new attempt for a new link).
- `failure: {code, message, retryable, signed_in_as?}`. `signed_in_as` is the
  address the provider reported for the signed-in account, when known.
  `retryable: true` means `POST …/retry` re-runs the store from the credential
  the sidecar still holds (until `retry_until`, 15 minutes after the CLI
  finished), with no second browser sign-in; after that the attempt becomes
  `expired`.

| `failure.code` | retryable | Meaning |
|---|---|---|
| `login_service_unreachable` | when the credential is held | sidecar stopped answering (three failed polls) or did not hand over the credential |
| `prompt_unrecognized` | no | the CLI printed output the adapter could not vouch for, ended without a prompt, or exited without a usable credential file; `transcript` shows the sanitized output |
| `provider_error` | no | the CLI ended with a provider message, e.g. Codex "device code login is not enabled" for the account or workspace (Upload stays available) |
| `code_rejected` | no | the provider refused the pasted Claude code |
| `save_failed` | no | the browser sign-in finished, but the Claude CLI (2.1.332+) could not save the login inside the sign-in service; `message` carries the CLI's sanitized reason, `transcript` its output, nothing was stored |
| `account_identity_mismatch` | no | renew: the login belongs to another provider account; nothing changed |
| `account_identity_unavailable` | yes | the provider identity could not be proven right now |
| `runner_unreachable` | yes | the auth runner could not verify the credential right now; `failure.runner_reachable: true` means the runner answered but its check was inconclusive, and `message` then carries the runner's reason (also stored as `reason` on the `provider_account.login_failed` audit row). A full account does not end here |
| `verification_failed` | no (yes for `canonical_timestamp_exhausted`) | the live probe rejected the credential, the runner read back an unusable refresh (`runner_updated_auth_invalid`: never resubmitted), or the store kept it pending |
| `engine_disabled` | no | the engine master switch went off during the attempt |
| `superseded` | no (yes for a generation race) | the account already holds a newer credential, or was removed |
| `interrupted` | no | the API or the sidecar restarted; nothing changed |

- `result` (only in `stored`): `{account_id, account_label, account_created,
  canonical_generation, verification_state: "verified"}`. `mode: "add"` with
  a provider identity the pool already has refreshes that account and answers
  `account_created: false` ("existing account refreshed"); `label` is applied
  only to a newly created account. Kimi has no provider identity, so a Kimi
  renewal could not detect a wrong account (relevant once Kimi is enabled).
- `transcript`: at most 60 sanitized lines of the CLI's output. Only the
  allowlisted URL and the one-time code survive verbatim; other links become
  `[link removed]` and token-like runs (24+ opaque characters) `[redacted]`.

Start errors (no attempt is created): 404 `not_found` (renew: unknown
account), 409 `engine_disabled`, 422 `login_engine_unavailable` (`extra:
{engine, reason}`), 422 `validation_failed` (`login_hint` must be an email
address and is Claude-only), 503 `login_service_unreachable`, 409
`login_in_progress` with `{attempt_id, mine}` (one open attempt per account
for renew, one open `add` per engine), 409 `login_capacity` (four open
attempts in total). An attempt is open while not final, and while a
retryable failure still holds its credential.

Per-attempt errors: 403 `login_not_creator` (`GET`, `code`, `retry` are for
the admin who started it), 404 `login_not_found`, 409 `login_not_awaiting_code`
(`state`), 409 `login_not_retryable` (`state`), 409 `interrupted` for an id
from an earlier API process, 422 `validation_failed` for a code longer than
4096 characters, empty, or containing control characters. `DELETE` is
idempotent: a final attempt answers its final view, any open one is
cancelled (the sidecar kills the CLI's process group and wipes its home).

Restarts: attempts live in API memory only (no table). Attempt ids start with
a per-process boot nonce; after an API restart `GET` or `DELETE` of an earlier
id answers HTTP 200 with `state: "interrupted"` and `failure.code:
"interrupted"` and every other field empty. The first overview after a
restart asks the sidecar for its open attempts and cancels those this process
does not know. A sidecar restart wipes every attempt home at startup; the API
turns the lost attempt into `interrupted`. Finished attempts stay readable for
30 minutes.

Live updates: every change the console shows (state, sign-in link, user code,
refused-code hint under `input_error`, failure, expiries) publishes
`accounts.login.updated` with exactly `{attempt_id, account_id, state}` (never
a URL or code), also when the state stays the same; CLI output alone (the
transcript) does not. The console invalidates `["accounts", "logins"]` and
re-reads `GET …/:id`, and does not poll. A stored login also publishes
`accounts.updated` and `auth.canonical` as any store does. Closing the dialog
does not stop the attempt (the API drives it in the background).

Audit (`logs`, details `{attempt_id, mode, engine, account_id, actor, actor_id}`):
`provider_account.login_started`, `provider_account.login_stored`
(`account_created`, `canonical_generation`), `provider_account.login_failed`
(`code`, `retryable`), `provider_account.login_cancelled`,
`provider_account.login_expired`. The canonical store logs
`account.credentials.web_login` (renew) or `account.enrolled.web_login` (add)
with `source_kind: "web_login"`.

Lineage: `web_login` is an explicit new login. For Claude and Codex a
candidate whose refresh token differs from the head's passes the live gate
even when the head carries a later `last_refresh` (a just-completed renewal or
a future-stamped head) and is then restamped strictly after it, as Grok and
Kimi already do for every login. Admin uploads keep the old rule (an older
stamp returns the existing head). A host still replaying the old pair after
a console renewal gets `historical_replay` and adopts the new head.

Configuration: `AUTH_LOGIN_URL` (compose default `http://auth-login:8080`)
and `AUTH_LOGIN_SHARED_SECRET` (one `.env` key mapped into both containers;
`bin/install.sh` and `scripts/deploy.sh` generate it when empty). Either one
unset means the service reports unavailable; the API still boots.

### Claude multiple accounts and live switching

Claude accounts carry a provider identity. On every Claude
credential store the server asks Anthropic who the token belongs to (`GET https://api.anthropic.com/api/oauth/profile`,
bearer = the uploaded OAuth access token, 5 s timeout; cached per access token: an identity for 6 h, a
refusal (401/403) or a rate limit (429) for 60 s, any other failure for 10 s).
Besides the usage read ([Claude usage read after a reset](#claude-usage-read-after-a-reset)), this is
the only call the server itself makes to Anthropic with a subscription token; it never refreshes and
never runs inference with one directly. The identity is `claude:<account_uuid>:<organization_uuid>` (stored as a
hash in `identity_key`); a default label becomes the account e-mail.

- A known identity always routes to its own account, even when the uploading session is bound to another
  one: a late rotation of account A from a session that has already moved to B updates A and never
  overwrites B.
- An unknown identity becomes a new account on a secure host (`account_created: true`, `account_label`),
  regardless of session binding or a sole existing account. Insecure hosts get HTTP 403
  `account_enroll_insecure_host` instead of enrolling. Host `POST /auth` `command=store` accepts
  `enroll: true` (no `session_id`/`account_id`) for an explicit enrollment from `clx accounts add`.
  This automatic enrolment is a deliberate Claude-only engine delta;
  Codex, Grok and Kimi enroll a new identity only on purpose (see the pool rules above).
- An operator replacement (`POST /admin/accounts/:id/credentials`) with another subscription returns
  409 `account_identity_mismatch`.
- A non-OAuth credential (API key) is never looked up; the lineage rules above apply to it.
- An OAuth token Anthropic does not name is **unresolved**: the lookup was refused (401/403: expired or
  revoked access token) or failed (timeout, network, 429, 5xx, unexpected profile shape). The uploading
  session's lease and the host's saved account are never taken as proof of ownership:
  - The exact access or refresh token is already stored under an account: a host upload is filed there
    (also when the session is bound to another account); an operator replacement naming another account
    stays 409 `account_identity_mismatch`.
  - Otherwise, with more than one non-removed account, for `enroll: true` / `POST /admin/accounts`, and for
    `POST /admin/accounts/:id/credentials` on an account with a known identity, the store is refused with
    **503 `account_identity_unavailable`** (`Retry-After: 30`). Nothing is stored and no account is created.
    `/sync/bootstrap` answers the same 503 instead of falling back to a retrieve. Wrappers of every version
    treat it as a transient store failure: the local credentials stay untouched and the upload is retried.
  - With at most one account the login is filed under it (a sole account keeps receiving its
    rotations during an Anthropic outage). Kimi has no such fallback: its hosts upload only logins, so an
    unidentifiable Kimi login gets the 503 even for a sole account.
  - A known login is also refused with that 503 when it matches no recorded identity while the identity of
    an account enrolled before identity detection could not be looked up (failed, not refused).
  Each refusal and each sole-account fallback writes one audit row `provider_account.identity_unresolved`
  per credential and ten minutes (`lookup`, `reason`, `outcome: refused|legacy_rules`, `account_id`,
  `session_bound`, `enroll`, `accounts`; no token material).

**Distribution policy** (`versions` key `account_policy_<engine>`):
`{mode: auto|manual, strategy: balanced|exhaust|reset_aware, spread: eng|normal|locker, soft_ceiling, hard_ceiling, min_dwell_minutes, pause: off|on, pause_after_seconds, pause_hold_seconds, use_up_before_reset_hours, reserve_release_hours, reserve_floor_percent}`,
default `auto`/`balanced`/`normal`/90/99/15, `off`/120/90 (see *Pause rounds* below), 24, 24 and 3. The band words are 10, 20 and 30 percentage points. The
score is `max(short, weekly)` used percent. The console calls `soft_ceiling` "Prefer below" and `hard_ceiling`
"Use up to" (D-19); the wire names are unchanged. `use_up_before_reset_hours` (whole hours, 0–72, 0 off) is read
by `reset_aware` only. A stored policy from before it reads with 24. `reserve_release_hours` (whole hours,
0–72, 0 off) applies in both modes and every strategy: it releases each account's quota reserve before its weekly
reset (*Account quota reserve* → Release before the reset). A stored policy from before it reads with 24.
  `reserve_floor_percent` (whole points, 0–20, default 3) is the part of a reserve that release never frees
  (`min(reserve, reserve_floor_percent)` per account; 0 releases down to 0); a stored policy from before it reads with 3.
- `balanced`: launches take the least used account; a running scope moves once its account is more than
  the band above the least used one. At or above `soft_ceiling` it moves to the least
  used account below `soft_ceiling` (ties: fewer sessions, then the lower ID), band or not; with none
  below it the band rule applies.
- `exhaust`: accounts are used in ID order up to `soft_ceiling`, then the next; when all are above it,
  up to `hard_ceiling`.
- `reset_aware` ("Expiring first"): the ceilings of `exhaust`, but in the order of the weekly resets
  instead of the IDs. Quota left at a weekly reset is lost and quota in a new window keeps for days, so the
  account whose weekly quota resets soonest is used first and a freshly reset one last.
  - Order: accounts below `soft_ceiling`, then those below `hard_ceiling`; inside each group the earliest
    weekly reset first, then the lower score, fewer sessions and the lower ID. With nothing below
    `hard_ceiling` a launch takes the least used account.
  - Use up before the reset (`use_up_before_reset_hours`, operator decision 2026-12-14): an account whose
    proven weekly reset (below) is at most that many hours away counts with the first group up to
    `hard_ceiling`, so the soft ceiling does not hold it back and the earliest reset goes first. Example:
    soft 90, hard 100; an account at 93 % resetting tomorrow takes the launch before one at 25 % that resets
    in six days. At or above `hard_ceiling` it is still skipped. Launches and running scopes take such an
    account only with at least 5 points of room below `hard_ceiling` (a running scope after the dwell, or at
    once when leaving an account at the soft ceiling); a launch takes one with less room only when no other
    account is below `hard_ceiling`, because a session that cannot switch live would hit the provider limit
    within minutes. A scope already on it stays there past the soft ceiling.
  - A 5-hour window earns no place in the order (operator decision 2026-12-29; the preference of 2026-12-09
    is gone). An account with one may therefore reach its reset with weekly quota its 5-hour limit did not let out.
  - The score stays the gate, so an account whose 5-hour window is full is skipped until that window
    resets, and an emulation-blocked account (score 100) is never chosen.
  - A weekly reset counts only while it is proven: a missing or unreadable one, one that has passed (the
    reading is stale) and one more than 8 days ahead are unknown. Unknown sorts after every dated account
    and never pulls a running scope over. Unlimited accounts have no reset.
  - Launches: a never-measured idle account still takes one launch per ten minutes to publish a reading;
    an account whose recorded reset has passed does not. If no account has a known reset, the launch falls
    back to the balanced choice.
  - Grok scores its billing window (`current_window.used_percent`) as the long window; only a
    weekly period is a weekly reset, so a monthly one sorts as unknown. A passed reset is no reading.
  - A running scope leaves an account at or above `soft_ceiling` for one below it. Between accounts on the
    same side of the ceilings it only moves towards a weekly reset at least 1 h earlier than its own and
    at least 30 min away, on an account with at least 5 points of room below that ceiling. It stays on an
    expiring account until the reset.
  - The quota limit for immediate moves and for `recommendation` is `hard_ceiling`, as in `exhaust`.
    `recommendation.message` names the weekly reset behind a reset-aware pick.
- `manual`: no automatic moves, except off a bound account that cannot carry on (reason `unusable`, see
  *Account switch safety*).
- Every target of an automatic move is a proven account (*Account switch safety*).
- Automatic moves wait `min_dwell_minutes` after the last change (prompt caches are organization-scoped);
  an account at the quota limit moves immediately when another has headroom. A scope on
  an account at or above `soft_ceiling` also moves without the dwell, in every strategy, but only to an
  account below `soft_ceiling` (and below its own ceiling): the scope then dwells on its new account, and
  the account it left is at the ceiling, so it cannot bounce straight back. A move between accounts both at
  or above `soft_ceiling` still waits for the dwell. Such a move stays a non-urgent `policy` move: a
  restart-only scope (Codex, Grok or Kimi without `live`) still waits for its next launch. Launches skip accounts
  blocked by emulated quota while others remain.
- The evaluator runs after every Claude usage report and every 60 s, and when a launch joins a scope
  whose account is paused or no longer verified. A scope on such an account is moved to the best proven
  account at once, under `auto` and `manual`, also when only one is left; with none it stays and the
  operator is told (`provider_account.move_blocked`).

**Live switching gate.** Claude scopes always switch live. A Codex,
Grok or Kimi scope switches only when both hold:
- the engine's fleet setting is on: `versions` key `account_live_switch_<engine>` (`1`/`0`; unset reads as on,
  only a stored `0` is off), read by `GET /admin/accounts/live-switch/:engine` and written by `POST /admin/accounts/live-switch/:engine`
  (`{live_switch: bool}`; `auth.read_metadata` / `auth.manage`; audit `account.live_switch.updated`;
  Claude answers `always: true` and refuses `false`), shown as a toggle on the Accounts policy form;
- every live lease of the scope advertises a switch mode. `POST /auth/sessions` accepts
  `switch_modes: ["live"|"restart", ...]` (422 otherwise) and stores it on that lease only
  (`provider_account_sessions.switch_modes`, migration 0155; never inherited, restated by every
  acquire). A wrapper's first acquire carries no modes; it states them by repeating
  the acquire with the same `session_id` and `account_id` once its switch supervisor runs (and, for
  Codex, its app-server is attached), and every heartbeat retries a statement that failed. `live`: the native CLI adopts new credentials in place; `restart`: the wrapper restarts its
  backend at an idle point (Codex app-server, Kimi `-S`). An interactive `cdx` TUI launch advertises
  `restart` (see `interface-cdx.md` → *Live switching by restart*). Grok
  advertises `live` for an interactive launch under the wrapper's private leader, with a scope of its own
  per launch; headless and `--no-leader` Grok runs advertise nothing (`docs/interface-cgx.md`). An
  interactive Kimi launch advertises `restart`; headless Kimi runs and native subcommands advertise nothing
  (`docs/interface-ckx.md` → *Account switching*).
- `/auth` and `/sync/bootstrap` with a `session_id` take the lease's account as authoritative. A
  presented `account_id` that differs (a sibling committed a switch before this wrapper's next
  heartbeat) is replaced by the lease's account for Claude and for any lease that advertised
  `switch_modes`; a lease without switch modes keeps the 422 `validation_failed` "Account does not match session".

With the gate closed, that engine has no `binding_generation`/`account_switch`
in acquire, heartbeat and `/auth` answers, `live_switch: false` in `GET /auth/accounts` and `quota_pool`,
`switch-request`, `switch` and `pause` answer 409 `account_switch_unsupported_engine`, the policy worker,
the abandoned-lease reaper and pool continuation leave the engine alone (exhaustion markers are still
written and steer launches, see *Provider usage-limit refusals and continuing on another account*), and the
account changes at the next launch. With the gate open:
- Directives carry `urgent` (an explicit operator/host/agent request, or the account being left is
  unusable or at the policy ceiling) and, for Codex, Grok and Kimi, `mode` (`live` when every launch of the
  scope can adopt credentials in place, else `restart`). A scope whose launches can only `restart` gets policy moves only when
  urgent; balancing waits for the next launch. `GET /admin/accounts/scopes` rows carry `switch_modes`.
- A per-engine target rule (the target-rule table in `account-policy.ts`) can refuse a target for a running
  scope (Grok equal-or-higher plan, Kimi live only between accounts sharing a device id). The rule
  sees the pool's plans: Grok refuses a target whose plan ranks below the bound account's (Free < Premium <
  SuperGrok < SuperGrok Heavy); an unknown plan or one not read within 24 h allows it. Claude refuses an
  account that is not `cvp_verified` while the scope requires Mythos (below). Refused targets are
  filtered out before the policy chooses; an explicit target gets 409 `account_switch_target_unavailable`
  (Mythos: extra `{rule: "engine_target_rule", requirement: "mythos"}`).
- `POST /auth/sessions/switch` answers per engine: Claude and Codex (the host owns the refresh) get the full
  canonical head as below; Grok and Kimi (the server is the single refresher) get the target's access-only
  projection with the fields of their acquire answer (`auth`, `access_token_digest`, `access_expires_at`,
  `canonical_generation`, `refresh_state`, `verification_state: "verified"`), also on a replay, never a
  refresh credential. An engine without a branch is refused before the binding moves. The commit may name
  `switch_mode: "restart"` so the ACCOUNT/1 notice says the backend was restarted instead of "at a turn boundary".
- Grok and Kimi acquire and heartbeat answers carry `binding_generation`/`account_switch` like Claude's.

`POST /auth/sessions` also accepts `prefer_account_id`, a soft choice for a new scope (`cdx|cgx|ckx accounts
use` and `account_switch` while the gate is closed): used when that account is enabled, verified and admitted,
otherwise the policy chooses as if nothing had been asked; a scope that is already bound keeps its account.
The strict `account_id` keeps its meaning.

**Claude Mythos** (`docs/interface-clx.md` → *Mythos for CVP-verified accounts*). `POST /auth/sessions` and
`POST /auth/sessions/heartbeat` take an optional `model` (Claude only; ignored for other engines, never
refused): trimmed, null or empty keeps the stored value, anything but a string or more than 128 characters is
422 `validation_failed` `param: model`. It is stored on the lease (`provider_account_sessions.model`); a repeat
acquire without it keeps the stored one, and a heartbeat writes only when it changed. A Claude scope
**requires Mythos** while any of its live leases runs a Mythos model: the lease's `model`, else the launch-time
`adapter_capabilities.supervisor_model` of the running agent session whose `provider_session_id` is the lease,
else unknown (no requirement). Such a scope moves only to a CVP-verified account in every path (policy
moves including `reset_aware` and unusable-account moves, drains, explicit requests, commit, rollback,
quota-continue targets, launch picks, `poolView` advice in `GET /auth/accounts`, `account_status`, `quota_get` and
QUOTA notices). A scope that requires Mythos but sits on an unverified account gets a switch to the best
CVP-verified candidate with `desired_reason: "model"`, in any policy mode, urgent and without dwell; with no
candidate nothing moves. Without a CVP-verified target the scope stays on its account (the normal quota stop
and continuation apply); a paused verified account keeps it and raises `attention.kind:
"mythos_target_unavailable"`. Claude acquire and heartbeat answers carry `model_access: {required: "mythos"|null,
satisfied, switch_requested}` (`satisfied`: no requirement or the bound account is verified;
`switch_requested`: a pending switch to a verified account). Launches:
- a Mythos launch in a new scope picks only among CVP-verified accounts; none usable: 409
  `mythos_account_unavailable`, no lease kept;
- a strict `account_id` naming an unverified account with a Mythos model: 409 `mythos_account_unavailable`;
  a soft `prefer_account_id` naming one is ignored;
- a Mythos launch joining a live scope bound to an unverified account keeps the join and requests the `model`
  switch (`model_access.switch_requested: true`); when no other CVP-verified account with a proven login
  can take the scope (the test the `model` move uses) its lease is released and the answer is 409
  `mythos_account_unavailable`.
Each refusal is audited as `provider_account.mythos_launch_refused` `{engine, scope_id, session_id, model,
account_id, reason}` (`no_cvp_account`, `cvp_accounts_unusable`, `preferred_not_cvp` or `join_no_cvp_target`).

**Live switching** (Claude, and Codex/Grok/Kimi scopes behind the gate above; otherwise 409 `account_switch_unsupported_engine`). A scope
(host, engine, native credential directory) moves as a whole. Every scope row carries
`binding_generation`, a pending `desired_account_id`/`desired_reason`/`desired_at` and `bound_at`.
`binding_generation` is an opaque fence that only grows for a scope. A lease joining a live scope
inherits it; a scope without a live lease starts at the current Unix time in seconds, which is above
any generation the scope had before (its rows are gone, but a wrapper remembers the number in its
binding file and ignores every answer below it).
- `POST /auth/sessions/switch-request` — `{engine, session_id, account_id: <id>|"auto", reason?: "agent"}`
  records a pending switch (`reason` `host` or `agent`); the target must be enabled, verified and of the same
  engine (409 `account_switch_target_unavailable`), and its login proven, live if need be (409
  `account_switch_target_unproven`, *Account switch safety*). Requesting the bound account clears a pending request.
  Returns `{binding_generation, account_switch}`.
- Acquire, heartbeat and `/auth` responses carry `binding_generation` and `account_switch`
  `{account_id, account_label, binding_generation, reason, requested_at, bound_account_usable}` or null; a
  connected communicator additionally receives `{type: "account_switch", engine, scope_id}`.
  `bound_account_usable: false` says the account being left is paused, being removed or not verified: the server no
  longer confirms its credentials, so the wrapper switches without that confirmation as
  long as the local login is one the server already holds, accepted on upload, or refused for good
  (including 409 `account_removed` for an account being removed).
- A launch that joins a live scope takes that scope's account, also a paused or unverified one: the
  sessions share one credentials file. It is not bound elsewhere on its own; the policy moves the scope.
- The wrapper uploads any pending rotation of the old account, then calls `POST /auth/sessions/switch`
  (Claude at once, also mid-turn: it rewrites the credentials right away and Claude Code
  re-reads them before every model request, while a request already in flight finishes on the old token;
  a Claude wrapper without mid-turn switching and the fallback wait for a turn boundary; restart engines at an idle point)
  with `{engine, session_id, scope_id, account_id, binding_generation}`.
  The server compares account and generation (409 `account_switch_stale` otherwise), moves every row of
  the scope, increments the generation, clears the request and returns `{account_id, account_label,
  session_id, binding_generation, previous_account_id, replayed, auth, canonical_digest,
  canonical_last_refresh}`. Agent sessions bound to the old account follow when no other live scope on
  that host still uses it.
- The commit can be repeated. When the scope is already bound to `account_id` at `binding_generation + 1`
  (the commit happened, but the wrapper never saw the answer or died before it wrote the credentials),
  the same request returns the same binding and the credentials again with `replayed: true` and
  `previous_account_id: null`, without a second move, audit row or notice. Any other mismatch stays 409
  `account_switch_stale`. The target's credentials are read before the binding moves: when they cannot
  be served the answer is 503 `account_unavailable` and the request stays pending. A target whose proof
  went stale, or (Grok/Kimi) whose renewal fails, withdraws the request with 409
  `account_switch_target_unavailable` (*Account switch safety*).
- Optional `credential_write: "unfinished"` on the commit reports that the credentials of
  the committed switch are still not on disk. The server writes one audit row
  `provider_account.switch_write_unfinished` per scope and binding generation and answers as usual.
- `/auth` retrieve from a session whose presented digest is a login the server holds for another account
  (the binding moved, the credentials file did not) answers `status: "outdated"` with the bound
  account's `auth` and `presented_account_id`, whatever `last_refresh` the client sent: refresh times of
  two accounts do not order each other.
- Each agent session that followed gets one server notice (`ACCOUNT/1 switched: …`, idempotent per
  scope and binding generation) naming the new and the previous account with their 5h and weekly
  usage, the reason, and that work continues. A session holding an open plan role gets its current
  `PLAN/1` brief appended while `plans_enabled` is on (card #2). When the new account is drained on purpose and below its
  target, the notice says so ("is being drained to N% weekly usage on purpose, so its high usage is
  expected"), so a high weekly figure is no false alarm. A commit with `switch_mode: "restart"` says the wrapper
  restarted the backend; for Kimi the server says "switched in place" instead when the previous and the
  target login share device id, OAuth host and base URL, the pairs the wrapper rewrites without a
  restart (interface-ckx.md, account switching). The notice is best effort: if it fails, the switch
  still stands and the failure is logged. A session that waits to continue a quota-failed turn gets
  no notice; its continuation names the account (see *Provider usage-limit refusals and continuing on
  another account*).
- A pending request ends without a switch when it is taken back, when its target is paused, removed or
  no longer verified, or when an operator, host or agent request has waited 24 hours without being committed
  (checked on every evaluator pass, also under the `manual` policy). Each such end writes
  `provider_account.switch_withdrawn` with `withdrawn` (`requested`, `readings`, `target_unavailable`,
  `target_unproven`, `expired`, `manual`). A switch requested by the policy carries `reason` `policy`, `drain` or
  `unusable` (*Account switch safety*), an explicit one `admin`, `host` or `agent`. A change of the distribution policy writes `account.policy.updated` with the admin, the
  previous and the new policy.
- **Pause rounds** (policy `pause: on`). A Claude wrapper that switches mid-turn needs no round; a round
  serves wrappers that switch only at a turn boundary and the turn-boundary fallback. The turn boundary a switch waits for needs every
  session of the scope to be between turns at once, which on a busy host rarely happens. The server can
  make that moment: it asks every session of the scope to hold itself at its next hook, records who was
  asked and who reported back, and releases everyone after the switch.
  - **Who can pause.** A lease is pause-capable once its session reported `capable`: a hook of the launch
    has run, so the session is gated (`docs/interface-clx.md` → *Pause, switch, resume*). The lease must be
    connection-owned and its provider stream attached. A round starts only when every live lease of the
    scope qualifies; a scope with a timed lease, a lease that is not pause-capable or a detached session waits for a
    turn boundary.
  - **When.** A switch is pending and has waited `pause_after_seconds` (0–3600, default 120) since
    `requested_at`; or it is pending and the bound account is at the policy's limit (`hard_ceiling` for
    `exhaust` and `reset_aware`, the quota limit for `balanced`), refused by the provider, paused or no
    longer verified, in which case the round starts at once; or a wrapper reports the credentials of the
    current binding as not written (`credential_write: "unfinished"`, repeated every minute while that is
    so, believed for three minutes). A request whose target is unusable gets no round.
  - **Pause.** Every lease row of the scope gets `pause_round` (a UUID), `pause_deadline`
    (now + `pause_hold_seconds`, 30–300, default 90) and `pause_state: requested`. The provider stream of
    each lease then carries `pause: {round, deadline, ready}` in its snapshot (`null` outside a round).
    The deadline is the server's clock; a wrapper measures the time left on the stream's server time.
  - **Reports.** `POST /auth/sessions/pause` `{engine, session_id, state, round?, reason?}` answers
    `{pause_capable?, binding_generation, account_switch}`. `capable` needs no round. `paused` records the
    session; when every lease of the scope has reported for the round, `pause_ready_at` is set on all rows
    and each stream says `ready: true`. `running` (the session can no longer vouch for itself) and
    `failed` (flush, commit or write did not go through; `reason` at most 300 characters) end the round at
    once. `done` (the credentials file belongs to the bound account) ends it and releases everyone,
    but only once no switch is pending for the scope: before the commit that file is the account
    being left, and a `done` then is accepted and ignored. A report for a round that is over is 409
    `account_pause_stale`.
  - **Commit.** `POST /auth/sessions/switch` takes `pause_round` when the wrapper commits inside a round.
    The server refuses it with 409 `account_switch_pause_expired` unless that round is the scope's own
    and has more than 10 seconds left. A commit without `pause_round` is judged as any other commit.
  - **Ending without a switch.** At `pause_deadline`, on `running` or `failed`, when a lease of the scope
    loses its provider stream, or when the policy is switched off, the round fields are cleared and the
    sessions go on. The request stays pending. The next round for that scope and binding generation waits
    2, 5, then 10 minutes after a round a session did not join in time, and 10, 30, then 60 minutes after
    a `failed` one. Backoff and the last outcome are kept in memory and lost with the owner process.
  - **Joining.** A lease that joins a scope during a round inherits the round with state `requested` and
    is not pause-capable until it says so; the round is ready only when it has reported too.
  - **Audit.** `provider_account.switch_pause_started` (`round`, `asked`, `from_account_id`,
    `to_account_id`, `reason`, `hold_seconds`), `provider_account.switch_pause_finished` (`round`,
    `session_id`, `asked`, `paused_after_ms`, `held_ms`) and `provider_account.switch_pause_aborted`
    (`round`, `reason`: `deadline`, `running`, `detached`, `failed`, `disabled`; `detail`, `asked`,
    `paused`, `waiting`, `blocker`, `waited_ms`). `provider_account.switched` carries
    `pause: {round, asked, paused_after_ms, committed_after_ms}` when the commit named a round.
  - Heartbeat, acquire and `/auth` answers carry `pause_capable` for a connection-owned Claude lease,
    and omit it for a lease that can never pause. A wrapper that can pause
    announces itself once and again when it reads `false` (a lease the server re-reserved).
- `recommendation` in `quota_pool` and `GET /auth/accounts` is computed with the scope's `bound_at` when
  the request names a session, so it does not announce a move the policy withholds for
  `min_dwell_minutes`. An `auto` target requested by an agent or host honours the fleet quota limit.
- Audit actions `provider_account.switch_requested`, `provider_account.switched`,
  `provider_account.switch_withdrawn` and `provider_account.switch_write_unfinished`; WebSocket
  `accounts.updated` and `provider.scope.switch`.
- Usage reports for an account the session no longer holds return `{status: "ignored", reason: "stale_account"}`.
  The same applies when a report's reset time matches another account's current window but not
  the bound account's own: Claude Code's statusline still shows the previous account's last
  response until the first request on the new account. While the bound account has a running
  window on record this check has no time limit; without one it applies for 30 minutes after the
  switch. A reading refused this way that keeps arriving for 30 minutes (no gap over 15 minutes)
  is stored after all, because the stored windows it was compared with can themselves have been
  filed under the wrong account.
- A stored reading is the account's, merged from every reporting session: within one window (same
  `resets_at`, 60 s tolerance) a lower percentage does not replace a higher one that some session
  reported within the last 60 minutes; a report without one of the two windows keeps the stored
  one while it is still running; a different `resets_at` is a new window and replaces the stored
  one. `fetched_at` is the time of the last stored report, also when a higher figure was kept.
- The policy re-evaluates its own pending `policy` switches. One that the current readings no
  longer call for is withdrawn, and a better target retargets it. Admin and agent requests stay.

`GET /auth/accounts` (`?engine=claude&session_id=…`) returns `{engine, policy, bound_account_id, binding_generation,
account_switch, live_switch, accounts[], recommendation}`. With more than one account, `/auth` retrieve and store
add `quota_pool`, and the agent `quota_get` answer adds `pool`. The auth block of
`/sync/bootstrap` (`include_auth`) carries `quota_pool` too, because a launch usually reuses that block after its
account lease.

- `quota_pool` contains `{recommendation, policy{mode,strategy}, bound_account_id, headroom, launch_account_id,
  live_switch, accounts[]}`. Each account is `{id, label, state, verified, proven, proof_gap, short_used_percent, short_resets_at,
  weekly_used_percent, weekly_resets_at, fetched_at, score, emulation_blocked, exhausted_until}`.
- `quota_pool` carries `pace` and `accounts[].pace` (see [Quota pace](#quota-pace));
  `GET /auth/accounts` adds `pace` and `accounts[].pace` the same way.
- `headroom` and `launch_account_id` mean the same as in `quota_advice.<engine>.pool` above.
- A bootstrap that carries a live `session_id` also gains `binding_generation` and `account_switch` in its auth
  block, exactly as `/auth` does. The wrapper's binding observer treats them the same way: a fenced update,
  without adopting a different account.
- Wrappers use these fields only for display (card, `status`, `doctor`, statusline) and for the quota-warning
  gate.

`recommendation` is `{action: continue|switch|pause, account_id, message}`: `pause` only when every
usable account is at its limit, so one account near its quota does not tell agents to stop. When an account with
room is left out only because its sign-in is not proven (`proof_gap`), the `pause` message names it, says why and
names the operator's fix ("ICS has room (49%) but its sign-in needs a check (its access token has expired): an
operator runs Accounts → ICS → Verify") instead of calling it at its limit. Other accounts with room that cannot
take the session (paused, sign-in broken, not CVP-verified for a scope that requires Mythos) are listed as "Not
usable for this session"; "At their limit" names full accounts only.

`quota_get` and the QUOTA/1 notice take it from one call (`AccountSwitchService.sessionPoolView`), with the
session's own facts as `GET /auth/accounts` does: when its scope was bound (no move is announced that the policy
will not request yet), whether it can change accounts while it runs, and whether it requires Mythos. The notice
uses the account's warning threshold, `quota_get` the fleet limit, so between the two only the notice names the
rest of the pool. In a pool a notice always carries `message`, then one sentence of advice:

| Recommendation | Advice in the notice |
| --- | --- |
| `switch`, or `continue` without `account_id` | "Do not stop working because of this account's quota." |
| `continue` with `account_id`: the session cannot change accounts while it runs | "This session keeps its account until then, so save a continuation checkpoint." (*then*: the next launch) |
| `pause` | "Save a continuation checkpoint and assess remaining work before more delegation." |

An emulated window that blocks new work (`hard_stop`) says so instead, and on `pause` an emulated window keeps its
own advice (pause until the reset, ignore, or finish the turn). An account without a reading is shown as "no
reading". A single account, or a pool that could not be read, gets the advice for this account alone; an unlimited
account gets no notice.

Admin: `GET /admin/accounts/policy/:engine` and `POST /admin/accounts/policy/:engine` read/patch the policy (POST
re-evaluates immediately). Both carry `auto_drain` (boolean; *Auto-drain* under *Account drain*): stored as the
`versions` key `account_auto_drain_<engine>` (`1`/`0`, unset reads as on), not in the policy JSON, audited as
`account.auto_drain.updated`; `false` for every engine but Claude, where POST refuses `true` with 422 (`param:
auto_drain`); `GET /admin/accounts/scopes` (`?engine=claude`) lists running scopes with host, bound account, generation,
pending switch and `pause` (`{pausable, blocked_by: [{session_id, reason: timed_lease|no_hooks|detached}], round: {id, deadline, ready_at, sessions: [{session_id, state, reported_at}]}|null, last: {round, outcome, at, asked, paused, blocker, detail}|null, retry_at}`); `POST /admin/accounts/scopes/switch` `{engine, host_id, scope_id, account_id|"auto"}`
requests a switch with reason `admin`.

### Account switch safety

An agent switch onto an account at its quota reserve is refused 409 `account_switch_target_reserved`; an operator switch may spend it and is marked `spends_reserve: true` (*Account quota reserve*).

Moving running work to another provider account is a production decision. A move happens only when the TARGET account's login is **proven** to work on the server
right now; otherwise nothing moves and the session stays where it is. This holds for Claude, Codex,
Grok and Kimi. A stored `verified` is not enough: the server never probes a head whose access token
expired (`unverifiableWithoutRefreshSpend`), so such a head can read `verified` with a dead refresh token.

**Proof** (`services/account-proof.ts`, pure). An account is proven when it is enabled, its head is
`verified`, for an OAuth head the access token is valid for at least 15 more minutes,
its `verification_checked_at` (a runner probe, or provider-accepted gateway
traffic) is at most 30 minutes old, and for Grok/Kimi the central refresh state is
not `login_required`. The access expiry is the `auth_payloads.access_expires_at` column; an OAuth head
(`credential_kind` set and not `api_key`) without one counts as expired, a legacy head without
credential metadata is judged by its check alone. Grok and Kimi heads are judged without the expiry
rule: the server renews their access tokens on demand (Kimi issues 15-minute tokens) and renews the
target before every commit, so their check and refresh state decide. A failed proof names its gap: `account_unusable`,
`not_verified`, `login_required`, `access_expired`, `check_stale`, `never_checked`.

**Bound accounts are not targets.** The account a scope already runs on carries on by its stored
verdict (enabled, `verified`, not `login_required`): a stale check on it never moves the scope. A Grok
or Kimi account at `login_required` is not usable at all: no launch, no move onto it, and scopes on it
move off.

**Gate points** (no bypass):
- Policy passes: every target of a policy or drain move, including drain pull targets and the account a
  returning drain hands its scopes to, is a proven account. A pending `policy`/`drain` request whose target
  lost its proof is retargeted or withdrawn (`readings`).
  A pass writes only against the binding and pending request it decided on: an `admin`, `host` or `agent`
  request made meanwhile, also one for the same account, stands and is judged by the next pass. A commit that
  fails withdraws only the request it was for; when another took its place it answers 409 `account_switch_stale`.
- Explicit requests (`POST /admin/accounts/scopes/switch`, `POST /auth/sessions/switch-request`, the
  quota-stop resume under `manual`): an unproven target is proven live first, synchronously, within about
  8 s. Not proven: 409 `account_switch_target_unproven` with `proof_gap` and, when a live check ran,
  `live_check` (`rejected`, `login_required`, `unverifiable`, `unavailable`, …) and `live_reason`; nothing is
  recorded. `account_id: "auto"` picks among proven accounts; with none it proves the account the policy
  would pick. Policy and drain requests never run a live check.
- Commit (`POST /auth/sessions/switch`): predicate only, no probe. Claude and Codex are judged on the
  exact head the commit then serves. A stale proof withdraws the request (`provider_account.switch_withdrawn`,
  `withdrawn: "target_unproven"`), starts a live check in the background (a policy request returns once the
  account is proven) and answers 409 `account_switch_target_unavailable` with
  `{withdrawn: "target_unproven", proof_gap}`; the binding does not move. The code is one every wrapper
  already drops (cxx `supervisor.go`), so no wrapper change is needed. A replayed commit is not judged again.
- Grok/Kimi commit: the server renews the target (`ensureFresh`, at least 2 minutes of validity left)
  BEFORE the binding moves. A renewal that fails withdraws the request (`target_unavailable`) and answers 409
  `account_switch_target_unavailable` with `{withdrawn: "target_unavailable", cause}`; the binding stays.
  The answer then serves the projection as the session now bound to the account (lease and attached
  provider stream are checked), which reuses the token just renewed.
- Quota continuation: `poolContinuePossible` and the switch wait of `quotaRecoveryGate` count only proven
  accounts with room (`poolMoveTargets`). Room only on unproven accounts waits for the failed account's
  reset and looks again every 5 minutes.
- Drain start (`POST /admin/accounts/:id/drain`): the server makes the account ready first (`makeReady`, up to 25 s): it
  renews and checks the sign-in (`demand`) and reads the quota. A sign-in the provider refused answers 409
  `account_drain_target_unproven` (`live_check`, `live_reason`). Anything else starts the drain: what is not ready yet
  leaves it `waiting` (`sign_in`, `no_reading`), nothing moves onto the account before it is proven, and it opens by
  itself. If the repair fails, the head fails, the drain ends `account_unusable` and the push `account_login` goes out.
  An explicit switch renews its target the same way (`demand`). Changing
  target or pull of a running drain needs no proof.
- Launch selection (`POST /auth/sessions`, internal leases, rescue media) prefers proven accounts. When no
  usable account of the pool is proven (runner down, idle pool), it falls back to the stored `verified` rule
  and logs a warning (at most one per engine and 10 minutes). The strict `account_id` pin and joining a live
  scope are not moves and keep the stored rule. A soft `prefer_account_id` is honoured only among the
  accounts the launch may choose from: an unproven preferred account is passed over while another account
  is proven.
- Advice: in `quota_pool` / `GET /auth/accounts`, `headroom` and `recommendation` count other accounts
  only when proven; `launch_account_id` follows the launch rule above.

**Dead bound account.** When the bound account is not usable (paused, failed, `login_required`), the policy
moves its scope off under ANY mode (`auto` and `manual`), at once (no dwell), onto a proven account only,
with the switch reason `unusable`: always urgent (`switchUrgent`), re-derived on every pass like `policy`
requests, never withdrawn because the policy is `manual`, and withdrawn (`readings`) once the bound account
can carry on again. The pick is the policy's (`selectForLaunch`). With no proven account the scope stays, and the operator gets one audit row
`provider_account.move_blocked` (`engine`, `scope_id`, `account_id`, `reason: "bound_account_unusable"`,
`bound_proof_gap`, `candidates: [{account_id, proof_gap}]`) and one `accounts.updated` event with
`attention: "no_proven_target"` per scope and account, again after 6 hours while it lasts.

**Live proof** (`services/account-live-proof.ts`, `proveAccountLive(deps, engine, accountId, {allowSpend,
reason, actor, trigger})`): Claude/Codex with a valid access token get a free runner probe
(`ensureServedVerification` with `forceLive`); with an expired access token only the refresh-spend hook
(`spendRefresh`, runner-refresh package) may prove it, and only when the caller allows a spend; without it
the result is `unverifiable`. Grok/Kimi run the central `ensureFresh` and then a forced probe. The verdict
is always the proof of the head as stored afterwards: a cached or unprobed `verified` is no proof. A
definitive rejection is stored by the probe (head `failed`; Grok/Kimi `login_required`), audited as
`provider_account.live_check_failed` (`engine`, `account_id`, `code`, `reason`, `actor`, `trigger`) and
published as `accounts.updated`; a timeout or runner outage stores nothing. Concurrent checks of one account
share one probe.

**Pool readers.** Three readers judge an engine's pool: the launch pick (`projectPool` and
`pickLaunchAccount` in `control-plane/streams/provider-pool.ts`, from the owner snapshot), the switch and
advice pool (`AccountSwitchService.pool` / `poolView`, from the account list, also behind `quota_pool` and
`GET /auth/accounts`) and the quota recovery (`poolQuotaState`). They share usable, proven and the quota
reserve. An account whose head pointer is empty is usable in none of them, since neither a launch nor a
switch commit can serve it; a `GET /admin/accounts` row still shows its newest credential's verdict, and its
`pool.usable` is false. The launch
pick and the switch pool score each engine's last good reading: a Kimi reading kept after a failed fetch
(`error_code` set) counts like Codex's newest successful one. Whether an account is unlimited is read by one rule (`quotaUnlimited`, as
`readQuotaPolicy`): a stored policy the schema refuses counts as limited for scoring and for the emulated budget
alike. Deltas kept on purpose:
- Credential metadata: the launch pick runs inside an owner command and reads only the head's metadata
  columns, so a head stored without credential kind or access expiry is judged by its check alone (see
  *Proof* above). The account list reads the expiry from the encrypted body when the column is empty, so its
  `proven` can be stricter for such a head.
- Emulated budget: the switch pool scores an account its emulated budget blocks as full (100), so nothing
  moves onto it; the launch pick skips it while another account is admitted and is refused only when all
  are blocked. Both keep work off the blocked account.
- Codex windows: selection scores a window shorter than 7 days as short and one of 7 days or more as weekly;
  quota emulation and `quotaSnapshot` count a window shorter than one day as short (emulation then emulates
  none) and emulation takes its weekly baseline only from an exact 7-day window. The questions differ.
- `poolQuotaState` scores the measured windows of `quotaSnapshot` (the newest reading, a failed one marked
  stale) and adds when each blocking window resets, because it decides when a stopped session can continue.

**Pre-verification.** The policy worker runs while a live scope, a drain or a pool (two or more usable
accounts of an enabled engine) exists. After each pass it live-proves pool accounts whose check is 20
minutes old or more, or whose access token would not outlast the proof: at most 3 per pass, at most one
attempt per account every 10 minutes whatever the outcome, oldest check first, expired Claude/Codex access
tokens with `allowSpend`. A Claude/Codex account is picked 60 min before its access expiry and
renewed then, so a resting account has no gap (operator rule 2026-12-29; before, it was renewed first 10 min after
the expiry and was no target for 25 minutes, three times a day). The worker also runs a pass at once when a head's verdict, access expiry, a Grok/Kimi
refresh state or an account's proof changes (a failed verdict does not wait for the 60 s tick); a
gateway request that only moves the check time of a proven head does not.

**Payloads.** `GET /admin/accounts` rows carry `proven` and `proof_gap`; pool accounts in `quota_pool` and
`GET /auth/accounts` carry `proven` and `proof_gap`, and their `verified` is false for a Grok/Kimi account at
`login_required`. `login_health` agrees with the proof: `ok` exactly when the login is proven
(judged on the login alone, so a paused account can read `ok`), `unchecked` for a verified login without a
check in the proof window or with an access token that would not outlast it, `rejected` also when the refresh
token's own expiry (`refresh_expires_at`) has passed, which is a proof gap too (`login_required`).
Grok and Kimi use the server's refresh state and verification time for both verdicts. The row still reports the actual access-token expiry.
`GET /admin/accounts/scopes` rows add `previous_account_id`, `requires_mythos` (Claude: the scope requires
Mythos, see *Claude Mythos*), `attention` (`{kind: "no_proven_target"|"mythos_target_unavailable", at,
bound_proof_gap}` while the policy cannot move the scope off its unusable account, for want of a proven
account or, for a Mythos scope, of a CVP-verified one; cleared once a move is requested or the account
recovers; the matching `provider_account.move_blocked` audit row carries the same `reason`) and `last_withdrawal` (`{withdrawn, at, to_account_id, requested_reason,
proof_gap}`, the scope's latest withdrawn request within 6 hours; in memory, an API restart forgets it).

#### Commit atomicity and in-step checks

`POST /auth/sessions/switch` moves the scope in ONE serialized step: one owner command re-reads the scope's live leases and re-checks, after every asynchronous part of the commit
(pool read, Grok/Kimi renewal), that every lease is still on the source account and generation with this
target pending, that every lease of the scope still advertises a switch mode (a sibling that joined
without one: 409 `account_switch_stale`, `cause: "scope_cannot_switch"`), that a named pause round is still
running and inside its deadline (409 `account_switch_pause_expired`), and that the target is still enabled
with a usable head (409 `account_switch_target_unavailable`, request withdrawn). In the same step it moves
every lease (recording `previous_account_id`), the agent rows bound through the scope (by
`provider_session_id`, else host-wide when no other scope still uses the old account), the target's
`last_selected_at`, and writes `provider_account.switched`. Being one step, a crash cannot leave the
scheduler and the quota gate on the old account while the wrapper runs on the new one.
A replayed commit (scope already at `generation + 1` on the target) writes no audit row but repairs agent
rows of the scope that are not on the bound account yet before it answers. The engine's target rule is
applied at commit time on fresh readings as at request time: a Grok target observed on a lower plan since
the request withdraws it (409 `account_switch_target_unavailable`, `rule: "engine_target_rule"`).

#### Native adoption

The binding moving on the server does not mean the running CLI uses the new login yet (the wrapper may lose
the commit answer or be unable to write the credentials). A launch reports adoption with
`POST /auth/sessions/adopted` `{engine, session_id, account_id, binding_generation, evidence?}` (host-authenticated,
like a heartbeat also on a suspended engine) once its native CLI runs on the credentials of that binding —
after a switch, and once at launch. Idempotent: `provider_account_sessions.adopted_generation` only grows
(`adopted_at` records when). A generation above the scope's, or the current generation with another
account, answers 409 `account_switch_stale` `{binding_generation, account_id}`; an older generation is
accepted and changes nothing. `evidence` names what the wrapper observed (`request`, `reload`,
`reattach`, `principal`, `resume`); it is informational, every report counts the same, and a value outside
`^[a-z][a-z_]{0,31}$` answers 422. Answer: `{adopted_generation, binding_generation, current, evidence}`. Acquire, commit
and binding answers carry `adoption_report: true` (the endpoint exists; wrappers call it only when they see
the field) and the binding answers `adopted_generation`. The quota and login continuations after a switch
wait for `adopted_generation >= binding_generation` of the session's lease, never longer than 2 minutes after
the move: an idle Claude or Kimi session reports only at its next model request (which the continuation itself
is), a Codex launch stops reporting after about a minute of server errors, and a wrapper that ignores `adoption_report` never
reports (for it a Claude statusline reading on the new account also counts; see *Continuation gates*).

#### Restating switch modes

Launches state `switch_modes` only once their switch supervisor runs:

- **`POST /auth/sessions/modes`** `{engine, session_id, switch_modes}` (host-authenticated; like a
  heartbeat also on a suspended engine). Replaces this lease's `switch_modes` and nothing else: no
  acquire, so no `last_selected_at` bump, no admission, no Grok/Kimi projection refresh or release; the
  account, binding generation, `expires_at` and pause state stay. Absent or empty `switch_modes`: the
  launch cannot switch. Modes are validated as on acquire (422). An unknown lease, or one of another host
  or engine, answers 404. Answer: `{session_id, switch_modes, scope_switch_modes, withdrawn}`
  (`scope_switch_modes`: what the scope shares now, empty while the engine's live switching is off).
  Acquire, heartbeat/binding and commit answers carry `modes_restate: true` when the route exists.
  A wrapper uses the route whenever it saw that field (a 404 `Route not found` falls back to the
  repeat acquire; a 404 for the session re-reserves the lease by heartbeat).
- **Pending modes.** An acquire may send `switch_modes_pending: true` without `switch_modes` (a wrapper
  does so for every launch with a switch capability that has not armed yet, never for Claude; a launch that
  then arms nothing clears it at once with an empty statement): the launch
  will state its modes with the route above once its supervisor runs (stored as the empty string,
  `switch_modes = ''`; NULL keeps meaning "cannot switch"). The scope's common modes
  leave such a lease out for 5 minutes from the lease's `created_at` (a repeat acquire keeps it); after that
  a lease that never stated modes counts as unable to switch, so a supervisor that died before arming never
  lets its scope switch without it. A scope of only pending leases cannot switch. A pending lease's own
  explicit `account_id` change on a later acquire is refused like any lease without modes. A non-boolean
  value is 422.
- **Withdrawal.** A pending switch of a Codex, Grok or Kimi scope whose leases no longer share a mode
  (a restatement cleared one, a launch without modes joined, a release left only pending launches, a
  pending launch's window ran out) is withdrawn: `provider_account.switch_withdrawn` with
  `withdrawn: "scope_cannot_switch"`, `by: "host"`, whatever the request's reason. Not while a lease
  without stated modes (NULL or pending) is younger than the 5-minute arming window, other than the one
  that just cleared its modes by restatement: a launch may acquire without modes and without
  `switch_modes_pending` and state them seconds later, so its join must not drop an operator's switch.
  The switch itself stays blocked meanwhile. The restatement, acquire and release routes check at once;
  the policy pass catches the rest once the window has passed. Claude scopes always switch
  live and are never withdrawn for this.

#### Rollback and launch fallback

- **Rollback.** When the account a scope was just moved onto turns out unusable (its login rejected, head
  failed, `login_required`) less than 15 minutes after the move, the policy pass moves
  the scope back to `previous_account_id` when that account is usable, allowed by the engine's rule, not
  exhausted and proven (or proven by a free live check now): a request with reason `unusable`, audited as
  `provider_account.switch_rolled_back` `{engine, scope_id, from_account_id, to_account_id, bound_at,
  bound_proof_gap}`. Otherwise the normal `unusable` pick applies. A watchdog `auth` failure ("Login
  expired" / 401) triggers a free live check of the account first (`AccountSwitchService.authFailure`).
- **Launch fallback.** `POST /auth/sessions` for a NEW scope without `account_id` retries on another
  account, at most twice, when the picked account turns out unusable: Grok/Kimi `ensureFresh` refused
  definitively (`grok_login_required`, `kimi_login_required`, `account_unavailable`), Claude/Codex without a
  servable verified head. Each retry excludes the failed accounts (`exclude`) and is
  audited as `provider_account.launch_fallback` `{engine, account_id, scope_id, session_id, code, reason,
  attempt, excluded}`. A launch joining a live scope, one with an explicit `account_id`, and transient errors
  (runner down, timeout) are answered without a retry. A soft `prefer_account_id` applies to the first pick only.
- **Refusals with live switching off.** A provider refusal (usage limit) is recorded as the account's
  exhaustion marker for every engine, also while `account_live_switch_<engine>` is off: it informs launch
  selection (a new launch goes to another account while one has room). Continuing the refused turn on
  another account stays gated on live switching.

#### Account identity for sign-in prompts

Additive fields, so a host can name the account in a sign-in prompt without the pool list:
`POST /auth/sessions` and `POST /auth/sessions/switch` answers carry `account_email` beside `account_label`
(the provider's own e-mail, `provider_accounts.provider_email`, or the label when it is an e-mail; null when
unknown, e.g. Grok today); `account_switch` directives carry `account_email` of the target; binding answers
(`sessionBinding`: acquire, heartbeat, `/auth`, pause, `GET /auth/accounts?session_id=`) carry
`bound_account_label` and `bound_account_email`.

#### Claude usage read after a reset

An account that passes its reset (plus a grace) without a newer reading
is read by the server, whether it is idle or a bound session simply has not reported since.
Claude readings are otherwise pushed by the statusline of a running session
(`POST /claude/usage/report`); without one, the console and the policy would keep the pre-reset figure.

- **When.** For each enabled, unmerged Claude account whose newest `claude_usage_snapshots` row has a
  window with a figure and a reset: at the earliest such reset + 10 min (the reset grace in `services/account-selection.ts`). The
  grace covers the statusline's ~5 min report throttle plus the 10 min clock tolerance of the report
  gate, so a session that is still working reports the new window first and the server never reads
  it. Deadline-driven owner worker `claude-usage-read` (operation `claude-usage`), off while Claude
  is switched off fleet-wide; any newer reading re-arms it at the new reset.
- **How.** `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` with the account's verified canonical
  access token, `anthropic-beta: oauth-2025-04-20` and `User-Agent: claude-cli/<version> (external, cli)` (the fleet's Claude
  Code target, at least 2.1.280, else 2.1.333): the read-only call Claude Code's `/usage`
  makes (`services/claude-usage-read.ts`). The same answer's banked resets are stored too ([Banked resets](#banked-resets-claude)). `five_hour`/`seven_day` `{utilization: 0..100 | null,
  resets_at: ISO | null}` go through the same window gate as a report (`reportedClaudeWindow`): a
  null or missing window is no reading, never 0 %; `utilization` with `resets_at: null` (a window
  that has not started) is stored as that figure without a reset. The row is stored with
  `source = 'server_read'`, `host_id` null, merged like a report (quota readings label its windows
  `claude_server_read`, a report's `claude_statusline`), then `claude.usage.updated` is
  published, the exhaustion marker is reconciled and the policy evaluates, as after a report.
- **Never a refresh.** An access token that has expired (or expires within 60 s) is not sent and
  the refresh token is not spent: the refresh spend below is licensed only to prove an account
  before work moves onto it, not for a usage read. Outcome `access_expired`; most idle Claude
  accounts are in this state, so they stay unknown until a login lands (a host upload, the console
  Verify, a refresh spend before a move). No inference, no login verdict: a 401/403 is recorded as
  this read's `rejected`, the head is not marked failed.
- **Bounded.** One durable record per account in `versions` `claude_usage_read:<account_id>` (JSON
  `attempted_at`, `outcome` `read|no_window|access_expired|no_credentials|rejected|unavailable`,
  `reason`, `row_id`, `payload_id`, `failures`, `next_at`; no credential material). It applies while
  `row_id` is still the newest reading. `access_expired`, `rejected` and `no_credentials` are not
  retried on the same `payload_id` (a new login lifts them); `unavailable` backs off 5 min doubling
  to 6 h (at least a 429's `Retry-After`); `no_window` waits at least 30 min. At most one read per
  account per reading, then the backoff.
- **Before the fleet moves (2026-12-29).** `services/account-switch/target-reading.ts`: when the policy picks a
  Claude account whose newest reading is older than 30 min, the server reads it first and decides again on
  the fresh figure; each account once per pass. The policy worker does the same once when new launches start
  going to another account. A refused token drops the account's login proof (`never_checked`), so the pass
  takes the next account and the worker checks the login. No answer within 5 s, or a read less than 30 min
  ago, leaves the known reading in force: the login is proven either way (`accountProof`). An account whose
  sessions run for 2 h on a host that reports no usage (`silentUsageHosts`) is read too, at most every 2 h.
  An account that stays at rest is not read. An operator's or agent's explicit switch does not wait for a reading.
- **On demand.** Two triggers read one account at once, past the reset rule: the console
  Verify of an enabled account (`POST /admin/accounts/:id/verify` → `usage`) and the creation of a new
  account (`readNewAccountUsage` in `services/account-usage-refresh.ts`, fire and forget after the
  store), so a new account does not show "unknown" until its first session. Both use
  `readClaudeAccountUsage(..., { force: true })`: the same access-token GET, still never a refresh
  (`access_expired` stays unsent), and a running `unavailable` retry wait is kept (answered `backoff`,
  nothing asked). Without a stored reading the record binds `row_id` 0, which no reading has, so it
  never holds back the scheduled read. Codex, Grok and Kimi take the same two triggers through their
  normal pollers with `force` (past the 5-minute spacing).
- **Until a reading exists.** The switch policy scores a window past its reset as no reading
  (`quotaWindowScore`), never as its old figure and never as 0 %; an unmeasured idle account gets the
  existing bounded trial launch (`selectAccount`), nothing more. The pace forecast assumes the window
  reset ([Quota pace](#quota-pace), `assumed_reset`). Its row shows "—"
  (console and app), the Overview "Not read since its reset", and it is never named as the least used.
  How old a reading is, is not shown (operator decision 2026-12-29): people see only what they have to act on.
- **Policy note.** The documented exception for server-side Anthropic calls with a subscription OAuth
  token covers the identity lookup (`claude-identity.ts`), this read-only usage GET, and the same GET on
  an operator's Verify, once for a new account and before the fleet moves onto an account with an old reading, plus the model-list read below; an account at rest is never polled. Anthropic's Consumer Terms restrict third-party use of such tokens.

#### Claude model list: automatic CVP detection

Anthropic has no field for Cyber Verification Program membership, but its Models API lists the
Mythos models only to a verified organization. Measured 2026-12-20 on the fleet's four Claude
accounts: the two verified organizations listed `claude-mythos-5-2` and `claude-mythos-5-1`
(`GET /v1/models/claude-mythos-5-2` 200), the two others listed no Mythos model (`GET
/v1/models/claude-mythos-5-2` 404 `not_found_error`). Nobody listed `claude-mythos-5`. So the
server sets `cvp_verified` itself (`services/claude-model-access.ts`; operator decision 2026-12-20).

- **When.** Once per canonical head of an enabled, unmerged Claude account: a new login or a
  refreshed token is a new head. Deadline-driven owner worker `claude-model-access` (operation
  `claude-model-access`), off while Claude is switched off fleet-wide. The console Verify of a Claude
  account reads it again at once (`POST /admin/accounts/:id/verify` → `model_access {outcome, served}`).
- **How.** `GET https://api.anthropic.com/v1/models?limit=1000` with the head's access token,
  `anthropic-version: 2023-06-01`, `anthropic-beta: oauth-2025-04-20` and the Claude Code user agent
  of the usage read. Free: no inference, no quota. `served` when an id matches `mythos`, else
  `not_served`; an empty or malformed list is `unavailable`, never `not_served`.
- **Never a refresh.** Like the usage read: an access token that has expired (or expires within 60 s)
  is not sent (`access_expired`), an account without a Claude OAuth login is `no_credentials`, and a
  401/403 is this read's `rejected` without a login verdict. None of the three is retried on the same
  head; `unavailable` backs off 5 min doubling to 6 h (at least a 429's `Retry-After`).
- **Record.** `versions` `claude_model_access:<account_id>` (JSON `checked_at`, `outcome`
  `served|not_served|access_expired|no_credentials|rejected|unavailable`, `reason`, `payload_id`,
  `mythos_models`, `failures`, `next_at`; no credential material).
- **The flag.** A decisive outcome (`served` / `not_served`) for the account's current head sets
  `cvp_verified` through the same write as the operator's PATCH (audited `provider_account.cvp_changed`
  with `actor: "server: Anthropic's model list"`, `source: "model_list"`, then `accounts.updated`,
  `settings.changed {key: "model_entitlements"}` and a policy pass). While that reading stands, a
  contrary `PATCH /admin/accounts/:id` `{cvp_verified}` is 409 `cvp_detected` `{served, checked_at}`.
  Without one (no OAuth login, an expired token, Anthropic unreachable, or a new head not read yet) the
  operator's switch decides. `GET /admin/accounts` Claude rows carry `cvp_detection {served,
  checked_at, mythos_models}` or null.

#### Banked resets (Claude)

Anthropic grants redeemable usage-limit resets ("Resets" on claude.ai, `/limit-reset` in Claude Code),
each with its own count and end date; an operator with several accounts needs to see which account holds
which reset until when. Only Claude so far: Codex has its own reset credits,
not read yet.

- **Source.** The `cedar_ember` block of Anthropic's OAuth usage answer (`https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`). Anthropic serves
  it only to a Claude Code User-Agent `claude-cli/<≥2.1.280> (external, cli)`; any other caller gets
  `eligible: false` with `ineligible_reason` `surface` or `cli_version`, which says nothing about the
  account and keeps its last reading. Per grant: `label`, `resets_total`, `resets_left`, `starts_at`,
  `ends_at`, `clears`, `type`, `gives_back_weekly`, `paused`, `usable_now`, `use_requires_limit`,
  `percent_used`, `unavailable_reason`. Spent grants stay listed with `resets_left: 0`. The grant `id`
  spends a reset; it is never stored or sent by a host, only `sha256(id)` (`grant_key`).
- **Kind** (as Claude Code 2.1.333 derives it): `gives_back_weekly` → `fable` (gives back what Fable used
  of the weekly limit); else `type`; else from `clears`: only `five_hour` → `session`, no `five_hour` →
  `weekly`, both → `full`.
- **Who reads.** The clx wrapper of a running session, with the host's own login, after 2 min and then
  hourly (at most once an hour per account and host), and the server's read after a reset
  ([Claude usage read after a reset](#claude-usage-read-after-a-reset)). There is no further server
  poll and no refresh spend for it: an account nobody works on keeps its last reading, which stays
  correct because a grant only changes when it is spent, and its expiry is derived from `ends_at`.
- **`POST /claude/banked-resets/report`** — host API key auth. Body: `cedar_ember` (the block, grant ids
  replaced by `sha256:<hex>`), optional `account_id`, `session_id` and `observed_at` (RFC 3339).
  Clients send the start of the provider observation; without `observed_at` the server uses arrival time.
  The server clamps small future clock offsets to arrival time and ignores observations more
  than an hour old or more than five minutes ahead. Equal or older readings cannot replace a
  newer account observation. An identical grant set only updates the account checkpoint. Same gates and attribution as
  `POST /claude/usage/report` (`stale_account`, `session_required`); a report naming no account answers
  `200 {status:"ignored", reason:"account_required"}`, one without a block `reason:"no_block"`. Stores
  into `provider_banked_resets` and `versions` `banked_resets_read:<account_id>`, publishes
  `accounts.updated` when anything shown changed, and answers `{status:"ok", eligible, grants}`. A fall in
  `resets_left` writes the audit line `accounts.banked_reset.used` with `weekly_resets_at` before and after.
- **Account field.** `GET /admin/accounts` (and every listing built on `ProviderAccountsService.list`)
  carries `banked_resets` on Claude accounts: `checked_at` (null: never checked, unknown rather than none),
  `eligible_at`, `source`, `eligible`, `ineligible_reason`, `cooldown_until`, `available` (resets left on
  grants that have not lapsed), `usable`, `used`, `next_expiry_at`, `likely_new_grant` (another account
  listed a grant that appeared after this one was last checked: campaigns reach every account at once)
  and `grants[]` with a derived `state`: `usable`, `held`, `pending`, `used_up`, `expired`, `gone`, and
  `advice` (below; null for spent grants or without a pace).
- **Advice** (`api/src/services/banked-resets/advice.ts`, computed by the quota-pace worker with Claude's
  pace and cached as `EnginePace.banked`: `advice` per `grant_key` and `line`, the pool's one recommendation,
  shown on the Pace panel). Per grant `{state, from, until, gain_hours, text}`, `state` one of `use_now`,
  `window`, `hold`, `expires_unused`, `not_usable`, `on_demand`:
  - `weekly`/`full`: every whole hour from now (or the grant's start or cooldown) to its end is tried in
    `simulatePool` with the account refilled there (`SimAccount.bonuses`; the reset schedule stays). The gain
    is the dry hours avoided; the corridor is the contiguous run of hours around the best that gain at least
    90 % of it, starting no earlier than an hour before the pool first runs dry. With
    `use_requires_limit` only hours where the account is out of capacity count. Grants are placed soonest end
    first, each with the earlier ones applied. Without a gain of at least 15 min: `expires_unused`, with the
    hours where the account gave back the most and its own reset is a day away.
  - `fable`: `use_now` when `percent_used.seven_day_overage_included` ≥ 50 and the weekly reset is ≥ 48 h away, else `hold`.
  - `session`: `use_now` when the 5-hour window is ≥ 95 % with more than 90 min to go, else `on_demand`.
  - Corridor edges move only by more than 2 h (hysteresis); `quota.pace.updated` is published when the advice changes.
- **Hosts and agents.** `GET /auth/accounts` for Claude adds `accounts[].banked_resets` (`checked_at`,
  `available`, `next_expiry_at`, `likely_new_grant` label, live `grants[]` with `label`, `kind`, `state`,
  `resets_left`, `ends_at`, `advice`) and a top-level `banked_resets` (`total`, `accounts_holding`,
  `next_expiry_at`, `next_expiry_account_id`, `recommendation`, `line`). `account_status` passes it through;
  `clx status` shows one line. Agents point a reset out; spending one stays manual (claude.ai → Settings →
  Usage, or `/limit-reset`).
- **Needs you.** Row `resets` (after `accounts`): grants the server advises spending, `use_now`
  ("N banked resets are worth using now") or `window` (named in the row's detail, "… worth using in
  its window"), over switched-on engines, in the warning tone; links `/accounts?engine=claude`. An
  expiry alone is not listed: a reset the pool does not need lapses without harm (operator decision
  D-11, 2026-12-14). The Accounts row and header colour by the same advice.
- **Push** (`api/src/services/companion/banked-push.ts`): `kind:"banked_reset"`, NORMAL priority, source key
  `banked:<account>:<grant_key>:expiry48|use_now`, once per device and occasion; see [Pushes](#pushes).

#### Refresh spend (Claude, Codex)

The server never probes an OAuth head whose access token expired: a probe would have to spend the refresh
token, and both providers rotate it per use and punish reuse (Anthropic revokes the whole family, OpenAI
locks reuse out after a short grace) while every host's native CLI holds the same grant
(`unverifiableWithoutRefreshSpend`, `canonical-auth-store.ts`). An idle Claude or Codex account therefore
cannot be proven live by a probe alone. The refresh spend (`api/src/services/account-refresh-spend.ts`) is
the one server path that spends such a token, deliberately and at most once.

`createAccountRefreshSpender({db, keyring, runner})` returns `spendRefresh(engine, accountId, context?)`
(`context`: optional `{actor, trigger}` for the audit trail), the hook `proveAccountLive` injects. It
answers `{ok: true}` or `{ok: false, code, reason}`:

| `code` | Meaning |
| --- | --- |
| `holder_present` | Something may be refreshing the same token; nothing was sent. |
| `recovering` | The provider refused the refresh token and a host may still bring a renewed login (*Repair before alarm*). Not marked failed; nothing is sent again. |
| `login_rejected` | The provider rejected the refresh token (`invalid_grant`) and no host brought a renewed login within 10 min, or it rejected the freshly refreshed access token. The head is marked `failed`. |
| `rotated_elsewhere` | The token was already used (`refresh_token_reused` or reuse wording), or a host upload became the head during the spend and won. Not marked failed. |
| `runner_unavailable` | Runner or provider unreachable, or the refreshed login's probe was inconclusive (the refreshed login is kept and the next call only re-probes it). |
| `unverifiable` | Not spendable: Grok/Kimi (central owner), engine switched off, account not `enabled`, head not `verified`, no refresh token, refresh token expired, access token still valid (a free probe proves it), or the token is fenced (below). |

**Spend safety.** All must hold, else `holder_present`:

- no live lease on the account on any host (`provider_account_sessions`: `ownership_mode = connection`, or
  `expires_at` in the future);
- no agent session bound to the account that is there on an online host: an un-ended `agent_sessions` row with
  `provider_account_id` = the account that is connected, or was heard from (`heartbeat_at`) within one lease TTL +
  detach grace. A row left open by a host that restarted holds nothing (2026-12-29)
  (`hostPresenceViews`);
- no `host_auth_states` row on the current head seen within the holder window: lease TTL (300 s) plus the
  detached-lease grace (300 s);
- the access token's expiry is known. How long ago it expired does not matter (2026-12-29; before, 10 min had to pass).

With `demand` (somebody needs the account now: a drain start, an explicit switch) the third check is skipped: only a
live lease or a present session holds the login. The hosts are asked for a newer login first all the same.

**Repair before alarm** (operator rule 2026-12-29). A refused token proves only that the server's copy is dead: a
native session may have renewed the login without the server seeing it (incident 2026-12-28/29). So:

- Before a send, the online hosts that ever fetched a login of this account (`host_auth_states`) are asked for
  theirs: the internal event `provider.login.wanted` `{engine, account_id, host_ids}` becomes an engine-only
  `auth_changed` frame on their control connections. The spend waits up to 5 s; if a new head arrives it answers
  `rotated_elsewhere` and sends nothing. No such host online: no wait.
- On `invalid_grant` the intent becomes `recovering` with `recover_until` = now + 10 min and
  `reason`; the hosts are asked again. The head stays `verified` but unproven, so it is never OK and never a switch
  target. A new head ends the wait. At the deadline the policy worker settles it: head `failed`, intent `rejected`,
  `live_check_failed`, and the phone push `account_login`. The intent is durable, so a restart changes nothing.
- A later host upload still heals a failed head.

**One spender.** The spend runs under a per-account lock (`makeAccountLock`, the owner's per-account
queue; a waiter gives up after 60 s with `runner_unavailable`).
Concurrent calls on one spender instance share one attempt. Before sending, a durable intent is written
to `versions` row `account_refresh_spend:<account_id>` (JSON: `engine`, `state`, `attempt_id`,
`base_payload_id`, `base_digest`, `base_generation`, `candidate_payload_id`, `error_code`, `started_at`,
`updated_at`, for `recovering` also `recover_until` and `reason`; no credential material). The fence applies only while the account head is still
`base_payload_id`; a new head (host upload, new login) lifts it.

| `state` | Next call on the same head |
| --- | --- |
| `refreshing` | The previous owner was lost after sending: becomes `uncertain`, answers `unverifiable`, never re-sends. |
| `uncertain` | Outcome unknown (runner timeout or reset, refreshed without bytes, candidate store failed): `unverifiable`. |
| `captured` | The refreshed login is stored as a pending candidate: re-probe and promote it, never re-send the base token. If the candidate's own access token lapses within 2 min, it is not probed (the provider's "access token has expired" says nothing about the login): the candidate's refresh token, which never left the server, is spent once under the same fence (`refreshing` → new candidate, the old one gets `superseded_at`). `invalid_grant` then fails base and candidate; a provably unsent request stays `captured`. |
| `recovering` | Before `recover_until`: `recovering`. After it: the head fails and the answer is `login_rejected`. |
| `rejected` / `rotated` / `done` / `superseded` | Terminal for this head: `login_rejected` / `rotated_elsewhere` / `unverifiable`. |
| `idle` | The runner proved nothing was consumed (connection never opened, runner 4xx, HTTP 429, a provider 4xx `invalid_scope` / `invalid_client` / `unauthorized_client` / `invalid_request`): a later call may send. A provider 5xx (`server_error`, `temporarily_unavailable`) is outcome-unknown and fences. |

**Flow.** Lock → re-read head and intent → spend-safety checks → intent `refreshing` → the runner's
Claude or Codex refresh route (one token-endpoint request, see docs/auth-runner.md) →
on `refreshed`, the replacement is stored as a pending candidate (`source_kind = runner`, parent = base)
with CAS on the base digest; if a host upload became the head meanwhile the store refuses it and the answer is
`rotated_elsewhere` → intent `captured` → free probe of the new access token (`/verify` or `/verify-claude`,
refresh-stripped) → promotion with CAS on the base head (`promoteRefreshSpendCandidate`). The promoted head
carries a fresh `verification_checked_at` and the new `access_expires_at`, so `accountProof` holds.
`invalid_grant` fails the head only after the repair wait above and while it is still the verified base digest (`failRefreshSpendHead`).

Audits: `provider_account.refresh_spend` `{engine, account_id, actor, trigger, phase: started|promoted|uncertain|not_sent|recovering, attempt_id, …}`;
`provider_account.live_check_failed` `{engine, account_id, code, reason, actor, trigger, …}` for
`login_rejected` and `rotated_elsewhere`. Both publish `accounts.updated`; a failed head also publishes
`auth.invalidated`.

`auth.invalidated` always carries `{engine, account_id}` (`account_id` null for the accountless
lineage) and means a head lost its verdict. Launch verification (`ensureServedVerification`, the
verification worker and the runner buttons) publishes it only when it fails the head; failing or
retiring a quarantined candidate it was retrying publishes nothing, because no host was served that
candidate.

A session that reports an authentication error while the live check gets no answer (`unavailable`) clears the head's
`verification_checked_at`: the account stops reading OK at once and the policy worker checks it again.

A Claude host upload from an older sign-in (`refreshTokenExpiresAt` more than 1 h earlier than the head's; a renewal
keeps it) never replaces a verified head whose access token is still valid: `outdated` / `older_internal`. It may
repair a failed or lapsed head.

Residual risk, by design of the checks: a host that fetched the head long ago and whose wrapper later
falls back to its local copy during an API outage would replay the spent token.

#### Planned renewal (Claude, Codex)

An idle pool account's access token (Claude: 8 h) is renewed by the server itself: pre-verification picks
it an hour before its access token expires and spends the refresh token as above, so the login stays proven. A
`renewal` is only seen when that did not happen in time (`proof_gap: access_expired` starts 15 minutes before
expiry): an open session still holds the login, or attempts fail. `GET /admin/accounts` rows say so in `renewal`
(`api/src/services/account-renewal.ts`), and the console and the companion read it neutral (operator rule
C1, 2026-12-15: a sign-in becomes a warning only after a check or renewal failed).

- Present only when the server renews the login: a Claude/Codex OAuth head (`credential_kind`
  `claude_oauth`/`codex_oauth`) of an enabled, usable account with `proof_gap: access_expired` and a known
  access expiry, its refresh token not expired, on an engine the worker pre-verifies (switched on, two or more
  usable accounts). Otherwise `null`: a single account is renewed by the host that uses it; Grok and Kimi are
  renewed centrally on demand and never read `access_expired`.
- `due_at` = `access_expires_at` - 60 min. The server never spends earlier; the
  spend-safety checks above are unchanged.
- `state`: `scheduled` until `due_at` + 11 min (one policy pass plus 10 min),
  then `overdue` (a host may still hold the login; the clients derive it from `due_at` too, so a cached row
  turns overdue on time); `failed` when an attempt ran and the server cannot renew this head: the fence on
  the current head is `uncertain` or `rotated` (`failure.code` `unverifiable` / `rotated_elsewhere`), an
  attempt at or after `due_at` answered `unverifiable`, `rotated_elsewhere` or `login_rejected`, or 3
  consecutive attempts answered `runner_unavailable`; `recovering` while the refused login may still be repaired
  by a host (`due_at` is then the end of that wait; present on every engine a spend ran for).
- `failure {code, at, reason, attempts}` comes from the attempt record, `versions` row
  `account_refresh_attempt:<account_id>` (JSON `{payload_id, code, reason, at, attempts}`, no credential
  material), which the spender writes after a failed attempt for the head it was made on, when it changes
  or once the same answer's record is 10 min old (so an answer first given before `due_at` is refreshed after it). It is a record, never a fence. Not recorded: a success, `holder_present`, `recovering`, and `runner_unavailable`
  because no runner is configured (the installation's setup, D-9). A new head makes it moot.

`scheduled`, `overdue` and `recovering` are neutral words ("Renews at 08:10", "Renewal pending", "Repairing sign-in") and count nowhere:
not in `pool.unchecked`/`logins_unchecked`, the Overview, `rank` or Needs you. `failed` is the one
not-checked login that warns (`loginUnchecked`), with Verify as its action. The other is a *stranded*
account (`pool.stranded`, counted in `pool.unchecked`): a pooled engine whose only accounts with room have an unproven
sign-in that no renewal or host in use mends. The row warns and carries Verify until the proof is fresh.

### Account drain

The drain maximum and the default target are lowered by the account's quota reserve; 409 `account_drain_reserve` when that leaves less than 50 (*Account quota reserve*).

An operator can load one account up to a weekly target and then hand its sessions back to the pool: a
drain. It is an override on top of the distribution policy, not a strategy, and needs no wrapper change.

- `POST /admin/accounts/:id/drain` `{target_percent?, overdrive?}` starts a drain, or changes the target of
  the running one (audit `provider_account.drain_started` / `provider_account.drain_updated`, both with
  `overdrive`). `overdrive: true` lets the drain run into the account's quota reserve (see *Quota
  reserve*, Drains); on a change, an absent `overdrive` keeps the running drain's choice, `false` ends it. At most one
  drain per engine is active: starting one ends the engine's other active drain in the same step (`ended`,
  reason `superseded`, audit `provider_account.drain_ended` with `superseded_by`; `drain_started` lists
  `superseded`). The decision runs inside one owner command over all the engine's drain keys, so two
  concurrent starts leave one active drain. A `returning` drain of another account keeps handing back. Answer
  `{account_id, drain}`, plus `superseded: [{account_id, account_label}]` when a drain ended so.
  `target_percent` is the weekly used percent at which the account stops being
  preferred, a whole number from 50 to the engine's maximum: 100 for Claude under the `auto` policy
  (`fullDrainAllowed`, see *Past the ceiling* below), otherwise the hand-over ceiling (`policyCeiling`), for
  Codex also at most `quota_limit_percent` (Codex refuses launches there). Default `min(95, handover)`, where
  `handover` is that ceiling-bound maximum (`drainHandover`), so only an explicit target passes the ceiling; outside
  the bounds 422 `validation_failed` with `min` and `max`. A change of a running drain that names no target keeps
  its target, clamped to the current maximum (a drain to 100 started under `auto` stays editable under
  `manual`), and may set a target at or below the current reading (latched `target_reached` on the next
  pass). A restart of a drain on record in the same weekly window keeps its `started_at`; every start, restart
  and change sets `changed_at`. Every drain pulls: it also moves running scopes
  of other accounts onto it and makes its drain moves urgent for scopes that can only restart (rule 4 and the
  paragraph after the rules). `pull` is not a choice: a body that sends it is
  accepted and the value ignored, every drain answers `pull: true`, and a stored
  `pull: false` reads as `true`. Where an engine's live switching is off nothing running can switch, so such a
  drain steers launches only. 409 `account_drain_unsupported_period` (Grok with a monthly or
  unknown billing period: a drain target is weekly; with a weekly period Grok drains like Codex and Kimi, up to the
  hand-over ceiling), `account_drain_unavailable` (paused, unverified, unlimited or removed),
  `account_drain_no_reading` (Grok only: no current weekly reading; elsewhere the drain waits for it and ends at most 7 days later), `account_drain_at_target`,
  `account_drain_target_unproven` (a new drain on an account whose sign-in the provider refused; *Account switch safety*), `account_drain_provider_limit` (a new drain on an account the
  provider refused at its weekly limit, `account_quota_exhausted_<id>` with `window: "long"`; body `until`,
  `window`; message "<name> is at its weekly limit until <until>; a drain can start after the reset"). The
  refusal comes before anything is written: the engine's running drain is not superseded (2026-12-15). A
  refusal of the 5-hour window, or of an unknown window, does not block a start: the drain waits
  (`waiting_reason: provider_limit`) and opens at the reset. A change of a running drain is not refused; the
  next policy pass ends it `provider_limit`.
- `DELETE /admin/accounts/:id/drain` stops it (`ended`, reason `stopped`; idempotent, `drain: null`
  without one). A stop only stops forcing the account (rule 5).
- Both use `auth.manage`; both re-evaluate the pool at once and publish `accounts.updated`.
- Stored in `versions` as `account_drain_<account id>` (JSON `{account_id, engine, target_percent, pull` (always
  written `true`, read as `true` whatever is stored)`,
  started_at, started_by, changed_at, long_resets_at, until, state, ended_at, ended_reason}`);
  no table, the audit log is the history. `until` is the weekly reset at the start. `changed_at` is absent on
  older records and reads as `started_at`. At most one per account and one active per engine; a policy pass
  that finds several active (older records) keeps the newest by `changed_at` and supersedes
  the others.

**Rules** (services/account-policy.ts), applied before the mode check, so they hold under `manual`:
an account is *open* while its drain is `active`, its weekly reading is below the target and its score is
below its ceiling: the hand-over ceiling, or the target for a drain past the ceiling (`accountCeiling`).
1. Launch: an open drained account takes every new launch (legacy duplicates: earliest weekly reset, then ID).
2. Hold: a scope on an open drained account stays; strategy moves do not take it away.
2b. Leave: a scope whose account is at or above `soft_ceiling` and which the strategy moves
   anyway goes to the open drained account first (earliest weekly reset), when that one has 5 points of
   room below its target and its own ceiling (`accountCeiling`), as for the pull, in every strategy, with
   reason `drain`; the dwell rules of the move stay the strategy's. Where the strategy keeps the scope only
   the pull (rule 4) moves it; under `manual` the strategy moves nothing. The move at the hard ceiling
   already prefers the open drain with that room, so the pool recommendation and the actual move name the
   same account. The 5 points (`drainRoom`) keep a running session, background subagents included, from
   landing on the drain's last points and being refused within minutes. A pull needs the same 5 points. A drain
   with less room is one account among the others to the strategy (so it is still taken when nothing else
   has headroom); launches (rule 1) take it while it is open.
3. Return: once the weekly reading reaches the target (or the drain is `returning`), the scope gets a
   pending switch with reason `drain` to the policy's pick among the other accounts, at once and without
   the dwell, in every strategy and in `manual`. With no headroom elsewhere it stays.
4. Pull (every drain): a scope on another account moves onto the open drained account when that has
   5 points of room below target and ceiling, the scope's dwell has passed or the scope was bound before the
   drain's `changed_at` (the operator's start or change is not held by the dwell), and the scope was not moved
   by an admin, host or agent since the drain began (`started_at`, `provider_account_sessions.bound_reason`).
5. Stop: a stopped drain moves nothing and keeps nothing away from its account (operator decision 2026-12-29).
   The strategy decides from the next pass on, so sessions stay when the account is next anyway. A
   `hand_back_until` stored by an older server is ignored. The auto-drain does not start again on the account
   in the same weekly window.
   A reached drain is no target of launches or moves while another account remains.
Pull targets and the account a returning drain hands its scopes to must be proven
(*Account switch safety*).

**Auto-drain** (`startAutoDrain` / `autoDrainCandidate` in
services/account-drain.ts). Each policy pass (`AccountSwitchService.evaluate`: on usage reports and in the account-policy
worker, every minute while it runs for live sessions, a drain or a pool of two usable accounts) starts a drain on its own where a drain may run past the ceiling:
Claude under the `auto` policy (`fullDrainAllowed`), with `account_auto_drain_claude` on (default) and the
engine not suspended (master switch). Due is an enabled, verified, proven, limited account not refused by the
provider now, whose weekly reset (newest reading, `weeklyDeadline`) is less than 24 h and more than 30 min
(the reset-aware horizon) away, at most 95 % weekly; several: earliest weekly reset, then ID. Nothing starts while
any drain of the engine is `active` or `returning` (decided again inside the start's owner command, so an
operator's drain is never superseded by it), nor on an account with a drain stopped by the operator
(`ended_reason: stopped`, an auto-drain or the operator's own) in the same weekly window (`long_resets_at`
within a minute of the current reset; the record stays 24 h, past the reset). The drain goes through the
ordinary start: target 100 (the engine's maximum), `until` the weekly reset, `started_by: "auto"`, pulling
like every drain, audited `provider_account.drain_started` and `account.drain.auto_started` (`{engine,
account_id, target_percent, weekly_resets_at, weekly_percent}`), published as `accounts.updated`. It ends by
the ordinary rules (`target_reached`, `provider_limit`, `window_reset`, `account_unusable`); an operator's start
supersedes it like any drain, and an operator's stop hands back and keeps it off that account until its weekly
window resets. Intentional engine delta: Codex, Grok and Kimi have no auto-drain, because their drains keep
the hand-over ceiling (see *Past the ceiling*). The console marks it "Draining (auto)" with
"Auto-drain: resets in …".

`drain` requests are re-derived on every pass like `policy` ones and are never withdrawn for age. A strategy
move whose target is an open drain (the bound account left the pool, reached the ceiling, or a soft-ceiling move by rule 2b) has reason `drain`,
and a pending derived request to the same target takes the new reason in place (`desired_at` kept; audit
`provider_account.switch_requested` with `previous_reason`). Under `manual` the strategy asks for nothing, so a
pending `policy` request is withdrawn (`provider_account.switch_withdrawn`, `withdrawn: "manual"`); an
`unusable` move off a dead bound account is not. With
`pause: on` the return of a reached drain is urgent (a pause round at once, as at the ceiling); with
`pause: off` it waits for a natural gap between turns, so the account can pass the target until then,
bounded by the ceiling and the provider. Without live switching, Codex, Grok and Kimi drains steer launches
only: running sessions keep their account until they exit. With it on (Grok switches live), a scope that can only restart its
backend (Codex, Kimi between devices) is moved by every drain: a drain move (onto the drained account, or
back off it at the target) is urgent (`switchUrgent`, `drainPulls`), so the wrapper
restarts at an idle point. For a drained Codex account `quota_week_partition` is reported as `0` (off)
in the host's quota controls, since the daily share would stop the drain.

**Past the ceiling**. Where a turn the provider refuses goes on by itself, a drain may run its
account up to 100 %: Claude switches running sessions live, and under the `auto` policy the refusal marker
moves the scope and the watchdog arms one continuation on the new account (quota-switch watchdog,
services/watchdogs.ts). There the drain carries `past_ceiling: true` on the policy, and its target replaces
the hand-over ceiling for that account only (`drainCeiling` / `accountCeiling`): launch selection, the hold,
the pull room, strategy moves onto it, the drain `phase` and the quota recovery's pool room
(`poolHeadroom`, `quotaRecoveryGate`) all use it. Every other account keeps the ceiling. At 100 in either
window the account is full: a 5-hour refusal sends its scopes elsewhere until that window resets, a weekly
one ends the drain (`provider_limit`). Peer deliveries and sessions without an agent-bus address get no
continuation: they stop with the provider's message and use another account at their next launch. Codex,
Grok and Kimi keep their maximum: a refused running session there is not yet shown to continue on another account; so does Claude under
`manual`. A running drain keeps `past_ceiling` from the current policy: after a switch to `manual` it
is bounded by the ceiling again.

**Ends**, latched by every policy pass (for every engine): `target_reached` (weekly reading at the
target, or at the engine's current maximum when the policy lowered it below the target) and `provider_limit`
(a refusal marker whose window is `long`; a refusal of the 5-hour window or of an unknown window passes, as in
`quota_pool`) set `returning`; `window_reset` (a weekly reset later than at the start, or `until` passed) and
`account_unusable` set `ended` with no forced move; `stopped` sets `ended` with no forced move (rule 5);
`superseded` (another drain of the engine started) sets `ended` with no forced move. Audit
`provider_account.drain_ended` (`reason`, `state`). An ended drain is removed after 24 h.

**Payloads.** `GET /admin/accounts` rows carry `drain` (`null` or the stored fields without `engine`, plus
`phase` `open|queued|waiting|returning|ended`, `weekly_percent`, `waiting_until` (when a waiting drain opens
again, when known), `waiting_reason` (`sign_in` | `no_reading` | `provider_limit` | `short_window` | `ceiling`, null unless
waiting), `queued_behind` (the account whose open drain goes first; only legacy duplicates are queued) and
`pull_room` (while open: whether there are 5 points of room to pull scopes; null otherwise), `blocked_reason`
(`mythos_target_unavailable` while handing back and running Mythos scopes cannot leave because no other
CVP-verified account can take them, else null) and `blocked_scopes` (how many)), `drain_max_percent` and `drain_ceiling_percent` (the highest target within the hand-over ceiling;
above it, up to `drain_max_percent`, the drain runs past the ceiling; for Grok the ceiling is always `null`, and the maximum unless its billing period is weekly). Pool accounts in `quota_pool` and `GET /auth/accounts`
carry the same `drain`. The policy (`GET /admin/accounts/policy/:engine`, `GET /auth/accounts`) carries a
read-only `drains` list (`{account_id, target_percent, pull, state, started_at, changed_at, past_ceiling?}` of active and
returning drains; `pull` is always `true`); `POST /admin/accounts/policy/:engine` ignores it. `recommendation` for a session on an open
drained account is `continue` with "being drained to N % weekly usage on purpose; keep working" and carries
`drain_target_percent`; so does the `switch` advice once the drain reached its target and the move back is
planned (absent otherwise). While it is set, the session gets no QUOTA/1 `warning` notice for that account
(one more delivery that asks nothing, the ACCOUNT/1 notice covers it); the `limit` notice still goes out,
and a warning goes out once neither holds.

### Quota stops

A quota stop is the record of a native session whose turn failed at a provider usage limit
(`agent_quota_stops`, services/quota-stops.ts). It is written from the watchdog activity
report (`POST /host/agent-sessions/:id/watchdog/activity`) when `failure: "capacity"` comes with proof:
`proof: "quota_limit"` for the provider's refusal (`quota_limit: true`: Claude, and Codex from its
structured `usageLimitExceeded`), also while the engine's live switching is off (the exhaustion marker is
written either way); its window and reset come from the marker or are inferred from the readings, and a
bare 30-minute default is stored as no reset. `proof: "reading"` for a fresh 100 % reading of a provider
window. Never for `peer_delivery`
sessions: their delivery owns the recovery. One live stop per address and native session (`open_key`); a
repeated report refreshes the open stop. A recovery that already runs for the session (a watchdog, a
pending persistent delivery) is linked and the stop starts as `recovering`, never armed twice. Grok
reports its credit-exhaustion `StopFailure` with `quota_limit: true`, also
`proof: "quota_limit"` while `account_live_switch_grok` is off; a live Grok session with its receiver
attached resumes `continue` (the Grok receiver submits the continuation at the next idle boundary), an
ended one `resume` or `manual` as for the other engines (interface-cgx.md, quota producer). Kimi reports its 429 refusal with
`quota_limit: true` from its `StopFailure` hook; like Codex's it is `proof: "quota_limit"` also while
`account_live_switch_kimi` is off. A live Kimi session resumes `manual` (`live_session_engine`: kimi-code
has no idle push for a continuation), an ended one on a resident daemon host by `resume`. A refusal on an
unlimited or disabled account records no stop, as the marker concludes nothing there.

States: `open` → `recovering` → `resumed` | `dismissed` | `superseded` | `expired`. The watchdog tick
reconciles live stops: a completed recovery is `resumed`, a continuation a later turn overtook is
`superseded`, an expired one `expired`, any other end puts the stop back to `open` with the reason in
`last_error`. An open stop becomes `superseded` when another native session runs at the address or a turn
began after the stop, `resumed` when a later launch registered with the same native session (a resume by
hand), `expired` after 7 days or when the address is archived. WS `quota.stops.changed {quota_stop_id}`.

- `GET /admin/quota-stops[?all=1]` lists the stops an operator can act on: `recovering` ones and `open` ones
  whose `resume.mode` is `continue` or `resume` (a stop whose agent is gone, or that only a command on the
  host could resume, is left out; closed stops too). `all=1` lists every one on record, newest 200. Answer
  `{stops, open_count, actionable_count, recovering_count, server_time}`: `open_count` counts every open
  stop, `actionable_count` the open ones listed by default (Needs you counts these); each stop is
  `{id, state, version, engine, host: {id, fqdn}, agent: {address, launch_name}, session_id,
  native_session_id, username, cwd, account: {id, label}|null, window, reset_at, proof, stopped_at,
  watchdog_id, schedule_id, resume_mode, resolved_at, resolved_by, last_error, resume}`. `resume` (open
  stops only) is `{mode, reason, command}`: `mode` `continue`, `resume` or `manual`, `reason` why it is
  manual (`target_unavailable`, `native_session_changed`, `live_session_engine`, `receiver_unavailable`,
  `host_not_persistent`), `command` the line to run on the host (`clx|cdx|cgx|ckx resume <native id>`).
- `POST /admin/quota-stops/:id/resume` `{expected_version, client_request_id}` resumes an open stop once;
  the same `client_request_id` answers again without a second effect. Answer `{stop, switch_requested}`.
  `continue` (a live Claude, Codex or Grok session with its receiver attached): one continuation through the
  non-terminating quota-switch watchdog, its text prefixed "An operator asked to resume this session.";
  it waits like the automatic one (`quotaRecoveryGate`: at once after a committed switch, else the
  earliest reset + 60 s). Under the `manual` account policy the resume also requests the switch of the
  session's provider scope (`target: auto`, reason `admin`): the scope of the lease the session registered
  with (`agent_sessions.provider_session_id`, migration 0161; each interactive Grok or Kimi launch is its own
  scope), else the one scope of that host, engine and account when exactly one exists; otherwise the
  continuation waits for the reset. `resume` (an ended session on a host
  whose resident daemon serves the user): a persistent `once` schedule (600 s progress timeout, 3 recovery
  attempts) resumes the exact native transcript; a missing transcript blocks it
  (`schedule_transcript_missing`), never a fresh session. Its run carries `quotaRecovery.stop_id` and waits
  for room or the reset. 409 `quota_stop_version_conflict` (with `version`), `quota_stop_not_open` (with
  `state`), `quota_stop_manual_resume` (with `reason`, `command`: no remote resume, this server never starts
  processes on a normal host), `reboot_recovery_active`, and the watchdog errors of
  `POST /admin/watchdogs` (e.g. `watchdog_already_active`, `adapter_upgrade_required`); 404
  `quota_stop_not_found`. Audit `quota_stop.resumed`.
- `POST /admin/quota-stops/:id/dismiss` `{expected_version?}` ("Mark handled") closes a live stop as
  `dismissed` and ends a recovery the operator started for it (watchdog `disabled` /
  `quota_stop_dismissed`; the resume schedule is disabled, a delivery already handed over is never
  revoked). Idempotent for a dismissed stop; 409 `quota_stop_closed` for another closed state,
  `quota_stop_version_conflict`. Answer `{stop}`. Audit `quota_stop.dismissed`.

**Operator override.** The resume is the explicit intent the quota policy's auto-resume switches
(`short_auto_resume`, `long_auto_resume`) wait for. It rides on `agent_watchdogs.quota_stop_id` and
`agent_schedule_runs.quota_recovery.stop_id` and passes only those switches, at every check
(`quotaRecoveryAllowed`, `quotaResumeGate`, `quotaRecoveryGate`, the watchdog policy and tick, delivery
claim and acceptance). Still fenced: the native session identity, the attempt budget, unlimited and
disabled accounts, deadlines, user stop and reboot handoffs. A continuation's fence (`quotaContinueFence`)
counts from the stop's `stopped_at`, not from the resume: a turn after the stop supersedes it.

### Provider usage-limit refusals and continuing on another account

A statusline reading is what the last successful response said. An account the provider has just refused
can therefore still read 93 %, and the pool would send more work to it. The refusal itself is recorded.

**Exhaustion marker.** `POST /host/agent-sessions/:id/watchdog/activity` accepts `quota_limit: true`
next to `failure: "capacity"`: the provider refused the turn with a usage limit of the account (not an
overload). `retry_not_before` then carries the reset the provider printed, when the wrapper could read it.
The server marks the account the refused run was on as exhausted, for every engine and whether or not
its live switching is on:

- Stored in `versions` as `account_quota_exhausted_<account id>` (JSON `{at, until, window, source,
  short_resets_at, long_resets_at, host_id, session_id}`), so it survives a restart.
- `until` is the stated reset when it lies ahead and at most 8 days away (`source: "provider_reset"`).
  Otherwise it is the reset of the measured window that is furthest along, if that is at 75 % or more,
  capped at 5 hours (`window_reset`). Otherwise it is 30 minutes (`default`), after which the account is
  simply tried again.
- Not marked: unlimited (PayG) accounts, a refusal not attributable to the run's account (see *Login
  rejections and stamped failures*), removed accounts and accounts the reporting host
  holds no live lease on. A second refusal never replaces a stronger or longer marker.
- While it holds, the account scores 100 wherever the pool is scored: launch selection, the live-switch
  evaluator, `quota_pool`, `GET /auth/accounts` and `GET /admin/accounts` (`pool.score`). The evaluator
  runs at once, so scopes on the account get a pending `policy` switch without the dwell, as for any
  account at the limit. Under the `manual` policy the marker still steers new launches; nothing moves.
- It ends at `until`. Before that, only a stored Claude usage report whose reset for the marked window
  is more than 60 s later than the one on record at marking ends it (a new window has begun). The same
  or a lower percentage never does: sessions that have not asked the provider since keep repeating old
  figures. There is no operator action to clear it.
- `GET /admin/accounts` rows carry `quota_exhausted` (the marker or `null`) and `pool.exhausted_until`;
  pool accounts in `quota_pool` and `GET /auth/accounts` carry `exhausted_until`. The stored percentages
  are unchanged.
- **Display:** while the marker holds and names a window, that window reads 100 % (`windowNow` in
  `account-view.ts`): console Accounts and Overview, companion accounts and quotas, Chatty's account
  card, and `weekly_used_percent`/`short_used_percent` in `quota_pool`, `GET /auth/accounts` and
  `quota_get`'s pool. A marker with `window: null` changes no figure. `usage.*` in
  `GET /admin/accounts`, the pace chart, the drain and the ranking, the `/auth` usage blocks and
  `quota_snapshot` keep the readings.
- Audit actions `provider_account.quota_exhausted` (`until`, `window`, `source`, `replaced`) and
  `provider_account.quota_exhaustion_cleared` (`reason` `new_window` or `expired`); both publish
  `accounts.updated`.

A wrapper that does not send `quota_limit` gets no marker; the account is then held back only by its
readings.

**Off-schedule resets** (`api/src/services/quota-reset-early.ts`). A provider can give an
account its quota back before the stated reset: OpenAI's occasional free reset of every Codex plan, a
Claude banked reset spent on claude.ai. Within one account and window the used share never falls before
the reset on record, so the server compares each stored reading with the account's previous one
(`detectEarlyResets`, pure). A window reset early when:

- the previous reading stated a reset that had not passed when it was taken, and the new reading came
  more than 5 minutes before that reset;
- the previous share was at least 10 %, the new one is at least 10 points lower and at most half of it.

Both provider variants count: the reset time moves to a new window, or the old schedule is kept. On
detection the account's exhaustion marker ends (`provider_account.quota_exhaustion_cleared`, reason
`early_reset`), which would otherwise hold it back until the old reset; the pool is re-evaluated; the
audit action `provider_account.quota_reset_early` records the windows with before/after figures and the
scheduled and new resets; and `versions` `account_quota_reset_early_<id>` keeps the last detection for
24 h. `GET /admin/accounts` rows carry it as `early_reset` (null otherwise), the Accounts row shows a
"Reset early" badge (Needs you does not list it: news, not an action), and the phone
gets one `quota_reset` push per detection (see [Pushes](#pushes)).

Where the comparison runs: Codex on every stored `/wham/usage` poll of an account
(`chatgpt-usage.ts`, server polls on its normal cadence, so a free reset shows within one poll);
Claude on every stored statusline report (`POST /claude/usage/report`), after the usage merge, so a
lower figure that the merge still holds back for up to an hour is detected once it is stored. Grok
(billing period) and Kimi readings are not compared yet.

Kimi sends `quota_limit: true` from its `StopFailure` hook when kimi-code names
the failure `APIProviderQuotaExhaustedError` (HTTP 429 `exceeded_current_quota_error`), without
`retry_not_before`; the marker is written also while `account_live_switch_kimi` is off. A Kimi usage reading does
not end it early, so it ends at `until`. Rate limits and an overloaded provider send `capacity` without
`quota_limit`. See [interface-ckx.md](interface-ckx.md), account switching.

**Quota gate of a recovery.** The account a turn failed on is where the interruption was observed, not
where the recovery has to happen. For an engine with live switching, the `auto` account policy and at
least one other usable account, the gate that every quota recovery passes before its continuation is
queued reads the pool:

- Ready when the session now runs on a usable account below the policy's limit (its switch is
  committed), when the account it failed on has room again, or when the session has ended and a new
  launch would get an account with room.
- Another account has room but the session has not moved: checked again every 15 s
  (`last_error: "quota_switch_wait"`) for at most 20 minutes. After that the gate of the failed account
  applies (`quota_wait`), looked at every 5 minutes so that a late switch still ends the wait.
- No usable account has room: wait until 60 s after the earliest account gets room back (its marker or
  its full window). Only accounts whose quota policy lets a recovery wait for that window count
  (`short_auto_resume` / `long_auto_resume`); if none does, the recovery stops with
  `quota_auto_resume_disabled`.
- Unchanged on every path: a changed native session stops with `quota_native_session_changed`, the
  attempt budget (one attempt plus three retries after 5, 15 and 30 minutes), deadlines.
- Where the pool decides, the reset of the failed account is not a due time. A recovery, and an
  agent's own watchdog whose turn failed on a usage limit, is first checked after the usual 5 minutes
  (with jitter), also when the provider stated a reset or the account's window is full; the gate
  produces whatever wait the pool needs. Elsewhere the first check stays at that reset.
- The receiver's claim and acceptance recheck the same native session, pool and binding used to
  queue the prompt. This also applies when the agent's supervisor, its own watchdog or a persistent
  wake already owns recovery. A move to an account with room can deliver the queued prompt even
  with weekly-reset recovery off on the failed account. The same delivery consumes one recovery attempt.

Other engines, the `manual` policy and a pool with one usable account keep the gate of the single
account described under *Account quota warnings and reset recovery*.

**Continuation gates.**

- *Real targets.* The targets are those of the session's own scope, by the switch's rules: live switching
  on, every launch of the scope advertises a switch mode, a restart-only scope moves only when the switch
  is urgent, the engine's target rule (Grok: plan readings of the last 24 h, equal or higher plan), a
  proven login with room. Without a real target no continuation is armed and the reset recovery applies at
  once; a waiting recovery stops waiting for a switch (`quota_switch_wait`) as soon as its scope loses
  its target.
- *Native adoption.* A continuation after a switch is held (`quota_switch_wait`) until the running launch
  uses the new binding: it reported adoption of the lease's current `binding_generation`, or 120 s passed
  after `bound_at` (for every launch, reporting or not: the wait is always bounded). For Claude a
  statusline reading the host filed for the new account after `bound_at` also counts, but only while no
  other launch on that host outside this scope is bound to that account.
- *Idle delivery.* A receiver without idle delivery (`kimi-hooks-v1`) gets no automatic continuation. The
  quota stop stays open as manual and one admin event `quota.stop.manual` (`quota_stop_id`,
  `session_id`, `engine`, `reason: "no_idle_delivery"`) is recorded (per API process; a restart may
  repeat it).
- *Turn identity.* The continuation is fenced by the failed turn's identity, both when it is queued and
  when the receiver claims it. Activity records carry `turn_started_at` (set when a record turns busy,
  back-dated by `evidence_age_ms`, or on an idle-to-idle turn proof that skips a sequence number); a turn
  that started more than 2 s after the continuation was armed ends it unsent
  (`quota_continue_superseded`), however quickly it finished. Late idle evidence of the failed turn itself
  still counts as clear. Records without `turn_started_at` keep the 15 s grace window.

**Reset recovery on the refusal alone.** Reset recovery is armed by a failed turn plus a fresh reading of
100 %. A refused account often reads less. The marker counts as that proof when all of
this holds: its `window` is known, the quota policy's auto-resume switch for that window is on, the host
has a resident daemon for the user (reset recovery terminates the session and only that daemon resumes
it), and the session is not a `peer_delivery` one. The recovery is the existing `quota:<native session
id>` watchdog with `quota.reset_at` set to the marker's `until`. A marker without a known window, or a
window whose auto-resume is off, arms nothing.

**Continuing the failed turn.** When a turn of a live Claude session fails on a quota limit (the marker
was written, or the account's stored window is exhausted) and another usable account has room, the
server arms one continuation for that session instead of the reset recovery:

- Conditions: account policy `auto`; not a `peer_delivery` session; the session's channel receiver is
  attached and can take peer messages; no live watchdog and no running persistent wake on the agent.
  Otherwise the reset recovery applies, with the gate above.
- It is a watchdog row with `task_key` `quota-switch:<native session id>:<time>` and `created_by`
  `quota:<session id>`, in `capacity_wait` with `last_error: "quota_switch"`. The session is alive and
  idle: this watchdog never sets `terminate_requested` and has no progress timeout.
- It passes the gate above. After the committed switch one message (`kind: "schedule"`) is delivered
  into the same native session: "The previous turn failed on a provider quota limit and now continues
  on account <label> (#<id>). Continue where you left off; check quota_get before heavy work; do not
  invent new work. …". It carries no `watchdog_finish` instruction; the watchdog completes with its
  delivery. A host without a resident daemon is served through the live receiver, and the continuation
  waits while there is none.
- At most one per failed turn, and only while that turn is the newest activity of the session. A turn
  that began more than 15 s after the failure (a typed prompt, a delivered message) drops it
  (`disabled`, `last_error: "quota_continue_superseded"`); a turn still running defers it. The session's
  native turn proof decides: `active`, or a finished `idle`, observed after the failure is a new turn.
  `unknown` is not (the failed turn leaves it, and so does a reconnect), and neither is the activity
  state decaying to `unknown` after 45 s without a hook. A session without a turn proof is judged by
  its activity state the same way. An agent that enables its own watchdog supersedes the continuation
  too. The fence is checked when the message is queued and again when the session claims it.
- The `ACCOUNT/1 switched` notice is not sent to a session with a pending continuation: it would start
  a turn of its own, and the continuation names the account.
- If every account is full instead, the continuation waits for the earliest reset as above and its
  deadline (2 hours) is extended to one day after that reset.
- A session that ended with the failure (not a user stop, which disables the continuation) is resumed
  with it on a host with a resident daemon, as reset recovery does; the new launch takes an account
  with room. Elsewhere the continuation waits for a receiver until its deadline.

Which setting decides: continuing on **another** account follows the account policy (`mode: "auto"`).
Waiting for a **reset** follows the quota policy (`short_auto_resume`, default on; `long_auto_resume`,
default off). A fleet with `manual` distribution gets only the reset recovery.

### Provider subscription plans

`GET /admin/accounts` includes an account-scoped `plan` object for every engine:
`{name: string|null, source: chatgpt_usage|claude_login|grok_settings,
observed_at: string|null, stale: boolean}`. ChatGPT plan names come from that
account's successful usage snapshot `plan_type`; Claude names come only from
`claudeAiOauth.subscriptionType` in its verified canonical login, with
`rateLimitTier` distinguishing Max 5×/20×. Claude observation time is the stored
payload's creation time, not a live billing check. ChatGPT slugs are the Codex
`PlanType` wire values (`free`, `go`, `plus`, `pro`, `prolite`→Pro Lite,
`promax`→Pro Max, `team`, `business`, `enterprise`, `edu` and their
`self_serve_business_*`, `enterprise_cbp_*`, `edu_pro` variants); a well-formed
slug the table does not know is shown humanised, `unknown` and malformed values
stay null. Quota sizes, selected models and account labels never determine a
plan. ChatGPT and Grok metadata older than ten minutes, Claude login metadata
older than 48 hours (it changes only on a token refresh), missing timestamps and
failed settings polls are stale. No credential fields are returned in `plan`.

`grok_usage_snapshots` holds Grok's cached plan name, observation time and sanitized
plan error (migration `0069_provider_plan.sql`). The existing five-minute
account poll also reads `https://cli-chat-proxy.grok.com/v1/settings`, using the
same fenced access bearer, engine/account gates, ten-second timeout and redirect
refusal as billing. `subscription_tier_display` is preferred over known
`subscription_tier` values, following [official Grok Build RemoteSettings](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-config/src/remote_settings.rs).
Plan and quota freshness are independent: a settings failure retains the previous
plan as stale; a successful response with no recognized plan clears the old name.
No additional Claude provider request is made.

### Grok subscription usage

`GET /admin/accounts` adds `usage.current_window` for Grok: `{used_percent, period: weekly|monthly|null, starts_at, resets_at, shared}` or `null` when no provider reading exists. `usage.supported` is true; `fetched_at` is the last successful reading, `checked_at` the last attempt, and `error_code` is a sanitized failure code. `stale` is true after ten minutes, after the provider period expires, or on a failed poll; failed polls retain the last successful window. Missing percentages never become zero, with one exception: a body with no `creditUsagePercent` and no legacy budget fields but a recognised `currentPeriod` type and a valid `end` is a fresh period whose zero the provider omitted, and reads as 0%. Legacy `short_*`/`weekly_*` fields stay null for Grok. The pool scores this window as Grok's long window (*Claude multiple accounts and live switching* → `reset_aware`); wrapper quota contracts are unchanged.

The API background worker polls `https://cli-chat-proxy.grok.com/v1/billing?format=credits` at most once per five minutes per account, with a ten-second request deadline and redirects refused. It wakes every thirty seconds for new accounts; disabled engines, paused/removed/merged accounts are skipped. Bearers come only from the existing fenced Grok auth owner. `accounts.updated` invalidates the existing admin queries after each observation. No billing write or top-up operation is performed. The endpoint is provider-owned and not a stable public xAI API contract; unavailable/changed responses remain visibly unknown or stale.

## Kimi inference gateway

Kimi Code exposes the OpenAI-shaped `/kimi/v1` surface with `sk-ckx-` bearer
keys. `versions.kimi_api_disabled=1` is seeded by migration 0130; operators
must opt in through `/admin/api/surfaces/kimi`.
Missing switch metadata or a failed switch read leaves this surface disabled.
Its backend defaults to `kimi` (`api_surface_backend_kimi`) and can be changed
independently of its key namespace and kill switch, like every other surface.
Kimi may also serve `/v1`, `/anthropic/v1` or `/grok/v1` through routing or a
key's `backend_engine`. The fleet engine switch follows the effective backend.

- `OPTIONS /kimi/v1/*` — Open CORS preflight, no gateway key required.
- `POST /kimi/v1/chat/completions` — Text chat, scoped bearer required.
- `POST /kimi/v1/responses` — Text Responses API, scoped bearer required.
- `POST /kimi/v1/completions` — Legacy text completion, scoped bearer required.
- `POST /kimi/v1/embeddings` — Explicit `400 unsupported_endpoint`.
- `GET /kimi/v1/models` — Enabled backend models (MoonshotAI catalog by default).
- `GET /kimi/v1/models/:model` — Strict single-model lookup.

Kimi supports model selection and system instructions. Client tools run through
the gateway tool protocol, as on every emulated backend, and streams are
synthesized from the finished answer. Images, output caps, sampling and stop
sequences return explicit 400s before credentials or execution. On Anthropic surfaces only, mandatory
`max_tokens` is accepted as unenforceable and omitted from `/exec`.
On the Responses wire (including `/anthropic/v1/responses`), missing native
usage is `null`. Claude and Grok totals include fresh input, cache reads, cache
creation and output; `input_tokens_details.cached_tokens` reports cache reads.
Reasoning tokens are part of output and appear as a detail only when measured.
Real zero counts remain zero. Codex gateway replies currently supply no usage counts.
OpenAI-compatible streams with `include_usage` preserve the same nullable usage
and native details in the final empty-choices chunk.
Kimi stream-json reports neither token usage nor a stop reason: OpenAI usage
and finish reason are `null`; Anthropic usage integers are zero (unavailable),
with `stop_reason: null`. These are not measured zero-token requests.
The former limit of 100000 UTF-8 bytes for prompt plus system instructions is gone:
the runner's Kimi reads the prompt from a private file. The runner's own bounds
apply as for every engine ([auth runner](auth-runner.md)). NUL characters return
`400 invalid_prompt` before credential access.
The runner uses `--agent-file` with `tools: []`, never `-p` with `--auto`/`--yolo`;
permission deny rules alone are insufficient. See [runner isolation](auth-runner.md#kimi-execution-isolation).

## Grok endpoint inventory

- `OPTIONS /grok/v1/*` — CORS preflight, without gateway auth.
- `POST /grok/v1/chat/completions` — Grok subscription chat completion, scoped bearer required.
- `POST /grok/v1/responses` — Grok text response, scoped bearer required.
- `POST /grok/v1/completions` — Grok legacy text completion, scoped bearer required.
- `POST /grok/v1/embeddings` — Unsupported endpoint, explicit non-retriable400.
- `GET /grok/v1/models` — Enabled Grok native model catalog.
- `GET /grok/v1/models/:model` — Retrieve an enabled native model.
- `GET /admin/grok/keys` — List Grok gateway keys without credential bodies.
- `POST /admin/grok/keys` — Issue a scoped sk-cgx- gateway key, returned once. Body: `{name: string, expires_at?: string, backend_engine?: "codex"|"claude"|"grok"|"kimi"}`. Omitted `backend_engine` retains endpoint-default routing.
- `PATCH /admin/grok/keys/:id` — Edit a Grok gateway key's name and routing (`backend_engine`, `source`, `fallback`).
- `POST /admin/grok/keys/:id/toggle` — Change a Grok gateway key active state.
- `DELETE /admin/grok/keys/:id` — Remove a Grok gateway key.
- `GET /admin/grok/settings` — Read gateway default_model and disabled.
- `POST /admin/grok/settings` — Change gateway default model/switch; unsupported parameters rejected.
- `GET /admin/grok/models` — List native catalog with enabled flags.
- `POST /admin/grok/models/:model/toggle` — Enable/disable a Grok gateway model.
- `GET /admin/grok/config` — Read engine-specific managed config metadata, including canonical `revision` (string, or `null` when missing).
- `POST /admin/grok/config/render` — Preview native TOML config.
- `POST /admin/grok/config/store` — Save managed Grok config with the shared optional `expected_revision` guard; returns the saved `revision`.
- `POST /admin/grok/version` — Set/clear the independent exact CLI pin. The fleet Grok target defaults to `latest` (the cached npm `@xai-official/grok` release) when nothing is stored; the built-in native floor (1.0.50) stays a floor and the fallback while no release is cached.
- `POST /admin/hosts/:id/grok-version` — Set/clear a host-specific Grok CLI pin.
- `POST /admin/runner/run-grok` — Run a read-only subscription verification with no credential bytes returned.

## Android companion

The native Kotlin app uses `/companion/v1` with a separate Bearer device credential;
admin cookies and browser Origins are not accepted there. It is paired from the
signed-in My account → Companion devices screen. Each credential belongs to that admin
and receives only their current capabilities, enforced strictly on every request.
Device credentials expire after one year; pairing again creates a new device.

- `GET /admin/companion/devices` — own devices, timestamps and push configuration readiness; requires `account.self_manage`.
- `POST /admin/companion/pairings` — own single-use five-minute QR JSON (`version:1`, HTTPS `server`, random `token`); returns `{qr, expires_at, device_id}` with the UUID reserved for this exact exchange (not a credential), creates an audit entry and replaces outstanding codes for that user. The browser confirms pairing only when that UUID appears in its own devices snapshot, refreshed by existing `companion.devices.changed`/owner events or manual Check status; no polling or inferred scan/connection progress. Migration 0107 stores the nullable reserved UUID.
- `DELETE /admin/companion/devices/{id}` — revoke an owned device and clear its FCM token; audited, publishes `companion.devices.changed`.
- `POST /companion/v1/pair` — `{token,name}` exchanges a QR token once for `{device_id,token,firebase,capabilities}`; the token is never logged or stored in plaintext.
- `GET /companion/v1/hosts` — `admin.read`; daemon-enabled host cards with `host_id`, `fqdn`, `default_cwd`, ready `engines`, `permission_modes` (per ready engine: `["default","plan"]` for Claude and Grok on cxx 0.9.146+ daemons, otherwise `["default"]`), safe `health`, `free_slots` and `startable`. No credential/runtime payloads.
- `POST /companion/v1/daemon-sessions` — `{host_id,engine,client_message_id,task?,title?,cwd?,permission_mode?}`; `permission_mode:"plan"` (Claude/Grok, needs a task) runs every turn in native plan mode until approved, `default` or omitted passes no flag so the host posture applies; requires messaging management plus Portal read/manage/transcript permissions. Empty task establishes contact only. Returns 202 `{operation_id,session_id}`; UUID is retained across retries. Rechecks host/engine readiness and capacity under the daemon lock. Owned remote conversations are projected in `/agents` with their logical ID and `daemon_session:true`; existing events/messages/answers/follows routes span or resume their bound Portal launches. Missing transcripts and unknown outcomes never trigger a replacement start.
- `POST /companion/v1/daemon-sessions/:id/stop` — `agent_messaging.manage`; stops a daemon session this operator started (other operator 403, unknown 404) and returns `{session_id,status}`. Repeating it on an ended session returns its status.
- `POST /companion/v1/daemon-sessions/:id/permission-mode` — `agent_messaging.manage` and `agent_portal.manage`; `{mode:"plan"|"default",client_message_id?,prompt_id?,version?}` sets the session's native permission mode for its next turn and returns `{session_id,permission_mode,changed,operation_id}`. With `client_message_id` (mode `default` only; also needs `agent_portal.reveal_transcript`) it is "Approve plan & execute": it stores `default`, then resumes the session with the execution instruction (202), answering `prompt_id` as `approve` when given. Retries with the same UUID are idempotent. Codex `plan` is 422 `permission_mode_engine_unsupported`; a wrapper older than cxx 0.9.146 is 409 `permission_mode_unsupported`; an ended session is 409 `daemon_session_unavailable`.
- `GET /companion/v1/workflow-runs` — `workflows.read`; `?limit=1..100&cursor=&status=` returns `{enabled,runs:[{run_id,workflow_id,workflow_version,title,status,outcome,summary,report_url,open_items,cancel_requested,awaiting_decision,created_at,updated_at,started_at,finished_at}],next_cursor}`. `awaiting_decision` is `evaluation`, `blocked` or null; it is informational, since evaluations are agent-written and no console route answers them.
- `GET /companion/v1/schedules` — `agent_messaging.read`; `{schedules:[{id,name,target,kind,at,cron,interval_minutes,timezone,enabled,paused,pause_reason,persistent,next_run_at,version,last_run,last_error,updated_at}]}` without prompts; `last_run` is the newest run's `{status,due_at,last_error,updated_at}`.
- `POST /companion/v1/schedules/:id/pause` — `agent_messaging.manage`; `{version}` disables the schedule through the schedule service and returns `{schedule,changed}`; an already paused schedule answers `changed:false`. A stale version is 409 `schedule_version_conflict`.
- `POST /companion/v1/schedules/:id/resume` — the same contract, enabling the schedule (the next occurrence is recomputed).
- `GET /companion/v1/git-director/merges` — `git_director.read`; `{enabled,merges:[{request_id,verdict,status,decided_by,reason,repo,repo_root,host,target_branch,branch,agent:{engine,username,task}|null,requested_at,age_seconds,lease_expires_at}]}` for waiting and allowed merge requests, oldest first. Read-only.
- `GET /companion/v1/projects` — `projects.read`; `{board_enabled,projects:[{slug,title,description,updated_at}]}` without archived projects.
- `GET /companion/v1/projects/:slug/board` — `projects.read`; `{project,columns:[{id,key,title,card_count,wip_limit,over_wip,truncated,cards:[{id,number,title,labels,priority,due_at,status,blocked_reason,assignee,updated_at}]}]}`; card `status` is `blocked|claimed|waiting|open` (`waiting`: unmet dependencies, or a question in the Questions lane), `assignee` `{username,host,role}` or null. Served from the card #3 board in the 1.0 shape; a project without a board gets its default board. Card details are omitted; a disabled board is 409 `project_board_disabled`.
- `POST /companion/v1/feedback` — `feedback.manage`; `{client_request_id,type,title,description,component?,priority?}` (strict) files orchestrator feedback through the `feedback_submit` service as the operator (`source.surface:"companion"`). 201 `{feedback:{id,status,title,component,created_at},replayed:false}`; a same-body retry is 200 `replayed:true`, a different body 409. Text only.
  Queued/running/stopping sessions project `presence: offline` when daemon health
  is stale or disconnected, unless a usable bound Portal relay remains. Stored
  `remote_status` and work outcomes are unchanged. Daemon health revision changes
  invalidate both `hosts` and `agents` WebSocket scopes, each filtered by its
  existing capability, so remote conversation cards refresh automatically.
- `GET /companion/v1/me` — identity, current capabilities, public Firebase configuration, notification preference, and followed session IDs. Also `read_sync_protocol: 1`, `room_notifications_protocol: 1`, `room_delta_protocol: 1` and `actor: "admin:<id>"` (the operator's room actor key; room events with this `actor` are the operator's own). R4 adds `remote_stop_protocol`, `permission_mode_protocol`, `workflows_protocol`, `schedules_protocol`, `quota_push_protocol`, `git_director_protocol`, `project_board_protocol` and `feedback_protocol`, each `1`. R5 adds `reactions_protocol`, `pins_protocol` and `search_protocol`, each `1`. `portal_queue_protocol: 1` advertises queued messages to a busy agent (`waiting_for_receiver` on send) and the cancel route below.
- `PATCH /companion/v1/device` — optional `fcm_token` (nullable), `notifications` boolean, `visible_session_id` (nullable UUID; a room id while a room is on screen suppresses that room's pushes); updates last-seen time. Visible-session suppression expires after 45 seconds.
- `DELETE /companion/v1/device` — self-revoke on logout.
- `GET /companion/v1/agents` — portal snapshot (`agents`, `generated_at`, `timings`), using `agent_portal.read`. With transcript permission, each agent also has `preview: {summary,cursor,created_at} | null`; open questions/attention take priority over the latest assistant reply. Independent numeric `reply_cursor` is the latest `assistant_message` event ID, or 0 when none; prompt/attention priority never changes it. It remains available for retained offline/ended conversations. Summaries are whitespace-normalized and limited to 160 Unicode characters. A reply lacking a summary uses a neutral notice, never an older preview or full response excerpt. Without transcript permission, preview and reply cursor are null. Reply-read watermarks use `reply_cursor`, never the preview cursor or lifecycle timestamps.
- Native naming: the scoped-bearer `/host/agent-sessions/{id}/events` endpoint accepts `type:"session_named"` with `payload:{name:string}` (trimmed, required, at most 1000 UTF-8 bytes; an optional `only_if_missing:true` atomically returns an existing name instead of replacing it; optional `native_session_id` fences native reports against the current binding, returning `agent_session_name_stale` on mismatch; other fields discarded). The session-bound `agent_session_name` MCP tool uses this mode so the AI can supply a missing name while preserving known names. These encrypted, idempotent events change neither session state, prompt/attention ownership nor unread reply counts, and never trigger push. GET/POST `/companion/v1/agents` project the latest name for the current native binding as `session_name` (normalized to 160 Unicode characters), null when missing or without `agent_portal.reveal_transcript`.
- `POST /companion/v1/agents` — the same snapshot with `{read_cursors:{"session UUID":cursor}}`, at most 500 entries. Cursors accept safe nonnegative integers or decimal strings; malformed/unsafe/oversized maps return 400, unknown session IDs are ignored. With transcript permission, `unread_reply_count` counts only this session's `assistant_message` events after its supplied cursor; omitted markers and GET count from 0, and no replies yield 0. Without transcript permission the count is null. Without `sync_reads:true`, submitted markers remain a device-local overlay and the request stores no receipt. With that opt-in, valid assistant-event markers in the authorized projection advance account-wide watermarks monotonically; stale, unknown, foreign-conversation and future cursors cannot advance them. Every authorized card adds `read_cursor`. Opt-in responses also echo `processed_read_cursors` for bounded outbox acknowledgement (including ignored input); only `read_cursor` is the authoritative shared position. New APKs persist pending receipts and drain all advances in batches of 500, retrying failures on reconnect. Shared receipts are merged with local markers for counts. `/me` advertises `read_sync_protocol:1`; `PATCH /companion/v1/device` can register the same protocol for silent read pushes. Existing native live events refresh other apps; protocol-capable background devices receive a metadata-only `kind:read` push to remove stale reply badges. Migration 0108 adds `companion_reads` and the device protocol column. Global event-ID gaps, other sessions, user messages, progress and questions never increase a reply count.
- `GET /companion/v1/agents/{id}/events` — bounded timeline, `after` cursor and optional `tail=1`; requires `agent_portal.reveal_transcript`.
- `GET /companion/v1/ws` — native Bearer WebSocket, independent of `ADMIN_WS_ENABLED`. Sends `{type:"hello",ts}`, `{type:"changed",scopes:["me"|"agents"|"approvals"|"hosts"|"rooms"],ts}`, ephemeral `{type:"room_activity",room_id,actors,ttl_s}` (TTL 8 s, renewed every 4 s, cleared with `actors:[]`/`ttl_s:0`), and `{type:"ping",ts}`. `rooms` and `room_activity` require `agent_messaging.read`. Scopes are capability-filtered invalidations for the existing REST reads, never admin event bodies or transcript text. A shared five-second reconciliation covers time-based state changes; ordinary changes publish immediately. Rechecks credentials/permissions and the global API kill switch, emits heartbeats every 15 seconds, and closes slow/disconnected clients. Revocation closes with 4001; transient/disabled service uses 1013. Reconnect refreshes snapshots and resumes the selected transcript by cursor.
- `GET /companion/v1/events` — legacy resumable foreground SSE using `after` and optional `session_id`; rechecks device/account authorization and portal state each page, closes slow readers. Retained for older APKs.
- `POST /companion/v1/agents/{id}/messages` — `{client_message_id,content}`, returns 202 and follows this conversation. Reuses the portal's UUID idempotency and live-receiver checks. The response is the message view (`message_id`, `status`, `attempts`, …) plus `waiting_for_receiver: boolean`, derived at response time (also on idempotent replays): `true` while the message is still `queued` and the agent's receiver is not ready. The admin console route `POST /admin/agent-sessions/{id}/messages` shares the service and returns the same field.
  - Queueing (operator messages only): a live session whose native control and owner presence are valid accepts a message while its automatic receiver is connected but not ready (no receiver attachment or no portal probe), provided the receiver reports no `failure` and is not `portal_closed`. The row waits in `queued` until the receiver claims it; no wrapper change is needed. A session without receiver state still requires an open relay (`relay_enabled`), because there `relay_enabled=0` cannot be told apart from a deliberate relay close. Answers and close requests keep the strict readiness check; a message that answers the open free-text question (stored as `kind:"answer"`) is queued like a message.
  - Cap: while the receiver is not ready, at most 20 undelivered (`queued`+`leased`) messages and answers per session; the next is 409 `agent_queue_full` (`limit: 20`). Ready receivers are not capped.
  - Expiry: a `queued` message or answer never offered (`attempts=0`) and older than 24 h is canceled instead of delivered, with the usual `message_canceled` undelivered event (`server:message-dead:<id>`); an expired answer reopens its question as withdrawing does (or expires it once its deadline passed or the session ended), so the next plain message answers it again. Applied at claim time and lazily on the next send to the same session; there is no periodic sweep, and session finish/relay close still cancel everything pending. Every answer that ends undelivered (expired, refused, attempts exhausted, not delivered, session ended) now writes that `message_canceled` event too.
  - Errors: 409 `agent_relay_not_ready` (receiver failed, portal closed, relay not open, or an answer/close while not ready), 409 `agent_offline` (no owning native instance, i.e. native control or owner presence missing; also for answers and close requests), 409 `agent_session_finished`, 409 `agent_queue_full`. `agent_message_lease_lost` is not a send error; it is used for lease loss on claim and ack.
- `POST /companion/v1/agents/{id}/messages/{messageId}/cancel` — `agent_portal.manage`; body `{}`. `messageId` is the send response's `message_id`; `{id}` resolves like the send route (a linked daemon conversation uses its bound portal session). Only a `queued` operator message or answer (`kind:"message"` or `"answer"`) can be canceled: it becomes `canceled`, a withdrawn answer reopens its question (or expires it once its deadline passed or the session ended), and a `message_canceled` event (`portal:message-cancel:<id>`, payload `{message_id,summary,delivery_status:"canceled",author,canceled_by:"operator"}`) is written; it raises no attention notice. 200 returns the message view plus `already_canceled:false`; repeating it returns 200 with `already_canceled:true`. `leased`, delivered, dead or close rows are 409 `agent_message_not_cancelable` with `{status,kind}`; an unknown message or one from another session is 404 `agent_message_not_found`.
- `POST /companion/v1/agents/{id}/prompts/{promptId}/answer` — `{client_message_id,answer,version?}`, returns 202, preserves first-answer-wins and follows the conversation. Both writes require `agent_portal.manage`.
- `PUT /companion/v1/agents/{id}/follow` — `{followed}` changes reply notifications for this device; requires transcript access.
- `GET /companion/v1/calls/current`, `POST /companion/v1/calls/{id}/decline`, `GET /companion/v1/calls/{id}/audio` (WebSocket) — calls of agents ([calls.md](calls.md#the-apps-side)); need `agent_portal.manage` and `agent_portal.reveal_transcript`. `/me` advertises `calls_protocol: 1`, and a device registers `push_protocol: 5` for the `call` and `call_ended` pushes.
- `GET /companion/v1/approvals` — current host-access `requests` plus default/max duration, currently 480 minutes; requires `hosts.activate_insecure`. Also returns `active_windows: [{host_id,fqdn,enabled_until,domain_allow}]` for insecure hosts with future deadlines, sorted by FQDN/ID, independently of daemon/engine readiness. `domain_allow` is a matching active domain name or null; a domain grant may reopen a host after individual disable. `fleet_window: {open,enabled_until}` exposes the fleet state, with a null deadline when absent. Dates are UTC ISO strings; secure, closed and expired host windows are excluded. Window changes share the `approvals` WebSocket scope and owner state/deadline notifications.
- `POST /companion/v1/hosts/{hostId}/insecure/disable` — `hosts.activate_insecure`; no body required. Reuses single-host disable: clears grant/grace, blocks session renewal and returns `{host_id,enabled_until:null}`. Repeated close is safe. Missing host returns 404; an open fleet window returns 409 `insecure_fleet_window_open`. Independent domain grants retain their existing reopening behavior.
- `POST /companion/v1/hosts/{hostId}/insecure/enable` — `hosts.activate_insecure`; optional `{duration_minutes}` in 0–480 (default: the host's configured window). Same service call as the console's **Open access**: opens the host's window or extends an open one from its deadline; secure hosts are refused (422). Returns `{host_id,enabled_until}`. Added for the Plasma widget (`plasmoid/`).
- `POST /companion/v1/insecure/window/close` — `hosts.activate_insecure`; no body required. Reuses manual fleet close, clearing all standing host grants and active domain allows, including permanent allows. Returns `{closed,hosts,domains}`; `closed:false` means no stored fleet window was removed or a concurrent reopen won, and clients must refresh. Both close operations audit the authenticated administrator and paired device as `actor:{admin_user_id,device_id}`. The Android app confirms the fleet-wide effect before calling this route.
- `POST /companion/v1/approvals/{requestId}/approve` — optional `{duration_minutes}` in 0–480, defaults to 480. Rechecks expiry under the same lock as console decisions; stale/conflicting decisions return 409.
- `POST /companion/v1/approvals/{requestId}/deny` — deny the current pending request; same capability and concurrency rules as approval.

Host access approves the existing insecure-host window; it does not grant agent
tool/command approvals. Finished conversations remain readable under portal
retention. Agent/engine switches and receiver readiness retain their existing
meaning; ordinary chats never wake engines; explicit remote starts and resumptions use the enabled host daemon and retain host assignments.

The owner compares committed portal event heads and per-device cursors in RAM. Source changes and actual retry/expiry deadlines wake the durable notification worker; an idle fleet performs no notification scans. It notifies ordinary questions and replies for followed conversations, plus explicit
important/critical/blocker notices for eligible devices regardless of follow state, skips
routine activity, and sends opaque IDs plus the source event's short `summary`
through FCM for agent notifications. Agent payloads additionally carry optional
`event_cursor`, a decimal string identifying the exact outbox source event;
approvals omit it. Retries preserve the same event cursor even if newer replies
arrive. Reply badges compare it with device-local read watermarks; push receipt
does not acknowledge a reply. REST snapshots reconcile suppressed/missed pushes
and older payloads without this field. Full response text is never sent. The optional
summary uses the existing encrypted event payload.
Jobs have unique source
keys, up to eight proven-safe send attempts, and expiry capped at the request's
five-minute deadline or one hour for chat. A durable dispatch intent precedes FCM I/O. Ambiguous network outcomes remain uncertain and are not automatically sent again; the app deduplicates notification IDs. Invalid FCM registrations are removed. Every send
rechecks the device, administrator capabilities and source state immediately before sending. Foreground presence and last-seen observations stay in RAM; disconnects do not require durable heartbeat writes. No browser
needs to remain connected. See [Android setup](android-companion.md).

Agent push data also carries `conversation_key` (`agent:<id>`), `agent_id`, `agent_name`, `sender_name`, `engine`, `event_id` and `ts`; a question (`waiting_input`) adds `prompt_id`, `answer_mode` when set, and `options`, a JSON string of at most six `{id,label}` answer buttons (answer with `answer` and `metadata.choice_value` set to the id). Room pushes (`kind:room`) follow the device's per-room mode: `default` for replies to the operator's messages and word-boundary mentions of the operator, `follow` for every message by someone else, `mute` for none; own messages, membership notes, events older than one hour and a room reported visible never notify. Enqueue and send require `agent_messaging.read` and `agent_messaging.reveal_content`. Room push data (strings): `room_id`, `target_id`, `event_id`, `conversation_key` (`room:<id>`), `room_title`, `sender_name`, `engine`, `reason` (`mention`|`reply`|`follow`; `request` reserved), `summary` (neutral text, at most 160 characters; never message content) and `ts`. The cursor is `companion_devices.room_change_cursor` into `agent_room_changes`; pairing starts it at the current head. `/companion/v1/ws` additionally sends ephemeral `{type:"room_activity",room_id,actors:[{address_id,name,state}],ttl_s:8}` frames to `agent_messaging.read` clients while a room member's native agent activity is `working`. They are renewed every four seconds and cleared with `actors:[]`/`ttl_s:0`; the server never persists them.

### Companion API 2 (app 1.0)

Additive to everything above: older APKs (≤ 0.10.2) and the Plasma widget keep
their routes, fields, defaults and error codes. Clients treat an absent field as
"not supported".

#### Live

`GET /companion/v1/ws` (the native WebSocket; there is no `/live` route):

- Scopes are `me`, `agents`, `approvals`, `hosts`, `rooms` and the new `quotas`. Each needs an explicit capability set and is sent only when the device holds all of it: `me` none, `rooms` `agent_messaging.read`, `agents` `agent_portal.read`, `hosts` `admin.read`, `approvals` `hosts.activate_insecure`, `quotas` `admin.read` + `auth.read_metadata` (as `/quotas`). An unknown scope is never sent. Older APKs ignore `quotas`.
- Owner state watch, by table: `adminUsers` → `me`; `companionDevices` → `me` only when a field `/me` reports changes (`name`, `notifications`, `push_protocol`, `read_sync_protocol`, expiry, revocation; push cursors, token digests and visibility never wake it); `companionFollows`/`companionDaemonFollows` → `me` when the followed set changes; `versions` is diffed by key: any key except `owner_*` heads → `me`, the portal event head `owner_portal_event_id` (how the owned path announces a new transcript event) → `agents`, the room change head `owner_room_change_seq` → `rooms`, `quota_*`/`account_*`/`engine_*`/`*_engine_disabled` → `quotas`, `insecure_*` (fleet window) → `approvals`; `hosts` → `hosts`, `agents`, `approvals`; `hostDaemons`, `hostDaemonSessions` → `hosts`, `agents`; `agentSessions`, `agentPrompts`, `agentMessages` → `agents`; `insecureAuthRequests` → `approvals`, `hosts`; `insecureDomainAllows` → `approvals`; `agentBusConferences`, `agentRoomEvents`, `agentBusMessages` → `rooms`; `providerAccounts`, `providerAccountSessions`, `quotaEmulationStates`, `authCanonicalHeads` and the four `*UsageSnapshots` tables → `quotas`. A write that moves only observation fields (session heartbeat and bridge expiry, host last contact and call counter) wakes no scope: snapshots show those values as of the last real change, and presence comes from connections. A renewed activity record still wakes `agents`, because the app shows activity until its expiry. Owner connection presence: `daemon` attachments → `agents`, `hosts`; `provider` → `agents`, `quotas`; others → `agents`, `rooms`; for session, receiver and daemon attachments only when the session (or daemon) goes online or offline, so a second connection or a reconnect overlap wakes nothing, while a changed attachment state always does.
- Admin events: `companion.devices.changed` → `me` only; `accounts.updated`, `accounts.login.updated`, `chatgpt.usage.updated`, `claude.usage.updated`, `quota.pace.updated`, `quota.policy.updated`, `quota.stops.changed`, `provider.scope.switch` → `quotas`; `engine.state.changed` → `agents`, `hosts`, `approvals`, `quotas`; other `host.*`/`engine.*` → `agents`, `hosts`, `approvals`; `agent_room_chat.*` → `rooms`; `agent_portal.*`/`agent_messaging.*` → `agents`, `rooms`; `insecure.*` → `approvals`; other `companion.*`, `user.*`, `admin.user.*`, `settings.*` → the five pre-1.0 scopes.
- Message send, prompt answer and daemon start do not publish `companion.devices.changed`; their table changes and Portal publishes reach the right scope. Follow changes still do. `PATCH /companion/v1/device` with the FCM token the device already registered writes nothing and publishes nothing.
- Revisions are per scope (`epoch:sequence`, the sequence counted per scope), so one change marks only the scopes it affects.
- Hints: a `changed` frame may carry `sessions: [uuid]` (with `agents`) and `rooms: [uuid]` (with `rooms`), collected in the debounce window from `agent_portal.sessions.changed {session_id}` and `agent_room_chat.changed {room_id}`. A Portal session bound to a daemon conversation also lists the daemon session id. Only UUIDs are forwarded, at most 50 per list.
  The list is omitted when larger, on attach/resync, when the portal event head advanced and no remaining session's event cursor moved (otherwise the advance is attributed to, and hints, the sessions whose `portalEventCursor` moved), when an `agent_portal.*` event without a session UUID arrives (sessions), and when an `agent_room_chat.*` event without a room UUID or any `agent_messaging.*` event arrives (rooms). Other table-watch changes, host and bus events keep it.
  The Portal publishes `agent_portal.sessions.changed {session_id}` after committed delivery, prompt, notice, naming and session-state changes (list under "Agent snapshot and delivery"); a pure transcript event (`progress`, `terminal_block`) publishes nothing and is hinted through its event cursor, so it wakes `agents` only, not `rooms`, the session's idle receiver hold or a coordination tick. The SSE `GET /companion/v1/events` re-reads on the same event head. Without a hint the client refreshes what is open.
  Example: `{"type":"changed","scopes":["agents"],"sessions":["…"],"epoch":"…","sequence":"…","ts":"…"}`.

#### /me and device

- `GET /companion/v1/me` adds `companion_api: 2`, `server_version` (the build's git commit, null when unknown), `device_expires_at`, `push_protocol` (the device's stored value), `resolved_push_protocol: 1`, `banked_push_protocol: 1`, and the four view flags `accounts_protocol`, `delivery_protocol`, `rooms_live_protocol`, `hosts_fleet_protocol`, each `1`, and `account_actions_protocol: 1` (account controls, see "Account actions" below), and `dictation_url`: the HTTPS origin set in `COMPANION_DICTATION_URL`, `null` when unset (the app then hides its microphone). All earlier flags stay. App 1.0 requires `companion_api >= 2`; a missing or `0` flag means "not supported".

  | Field | Value | Advertises |
  |---|---|---|
  | `companion_api` | `2` | this contract (Companion API 2) |
  | `push_protocol` | `1` to `4` | the device's stored push protocol (`PATCH /companion/v1/device`) |
  | `resolved_push_protocol` | `1` | `kind:"resolved"` pushes to protocol 2 devices ("Pushes") |
  | `banked_push_protocol` | `1` | `kind:"banked_reset"` and `kind:"quota_reset"` pushes to protocol 3 devices only ("Pushes") |
  | `login_push_protocol` | `1` | `kind:"account_login"` pushes to protocol 4 devices only ("Pushes") |
  | `accounts_protocol` | `1` | `GET /companion/v1/accounts` ("Accounts") |
  | `account_actions_protocol` | `1` | `PATCH|POST|DELETE|GET|PUT /companion/v1/accounts/{id}...` ("Account actions") |
  | `delivery_protocol` | `1` | the S5 snapshot fields, per-message `delivery`, `deliveries` and 409 `agent_offline` ("Agent snapshot and delivery") |
  | `rooms_live_protocol` | `1` | `GET /companion/v1/rooms?view=live`, the per-room fields and room delivery fields ("Rooms live view") |
  | `hosts_fleet_protocol` | `1` | `GET /companion/v1/hosts?view=fleet`, start replay, approval fields and daemon `liveness` ("Hosts fleet view, approvals, starts") |
  | `room_send_timing_protocol` | `1` | `delivery_timing` on `POST /companion/v1/rooms/send` (see the shared room `Send` body). Without it the app never sends the field, because the strict body would refuse it |
- `PATCH /companion/v1/device` accepts `push_protocol` (integer `1` to `4`; 3 means the app also renders `banked_reset` and `quota_reset` pushes, 4 also `account_login`); any other value is 400 `invalid_push_protocol`. An app that gets 400 retries with the next lower value, then without the field. Migration 0165 adds `companion_devices.push_protocol TINYINT NOT NULL DEFAULT 1`; 0.10.x never sends the field and stays at 1.

#### Pushes

- `kind:"resolved"` (protocol 2 devices only; 0.10.2 would show an unknown kind as "Agent update"): `ref` `approval|prompt|notice`, `target_id` (the conversation id, or the host id for approvals), `item_id` (request, prompt or notice id), `resolution` `approved|denied|expired|answered|withdrawn|handled`, `resolved_at`. Sent once per device and item, and only to a device that was shown the item (its approval, question or notice push reached `sent`, `uncertain` or the outbox), when the host-access request leaves pending, the prompt is answered or expires, or the notice is resolved. Source key `resolved:<ref>:<item_id>`; collapse key `resolved:<item_id>`.
- Android priority: `read`, `room_read`, `resolved`, `banked_reset` and `quota_reset` are NORMAL; approvals, questions, replies, attention, rooms and quota stay HIGH. The server sends no unread-summary push.
- Approval pushes (all devices) add `fqdn`, `request_ip` (may be empty), `engine`, `requested_at` and `expires_at`.
- Pushes that carry a pending prompt add `prompt_version` and, for one to three choices, `choices` (a JSON array of labels). Protocol 2 devices get a waiting-input prompt with `answer_mode` as `kind:"question"` whether or not the conversation is followed; protocol 1 devices keep the earlier behaviour.
- Quota pushes already carry `account_id` and `resets_at`; `pool_code` is not sent yet (open: the quota push path does not run the "Accounts" pool derivation).
- `kind:"account_login"` (HIGH; only to devices with `push_protocol` 4, `api/src/services/companion/login-push.ts`): an account whose sign-in the server could not repair, by the console's own rule (`needsAttention` or `loginUnchecked`; never while `recovering`). `engine`, `account_id`, `account_label`, `summary`, `conversation_key:"account_login:<account>"`. Once per device and login (source key `login:<account>:<payload id>`), read fresh at send time: a login that works again cancels it. Still broken after 8 days, it is sent again. A working sign-in whose refresh token ends within 3 days is reported ahead, once per end (source key `login:<account>:ends:<hour>`): then `account_label` is absent and `summary` names the end, because no renewal moves it.
- `kind:"quota_reset"` (an off-schedule reset of any engine; only to devices with `push_protocol` 3): `engine`, `account_id`, `account_label`, `windows` (`short`, `long` or both, comma-separated), `detected_at`, `summary` (e.g. "Work (Codex): the weekly limit is back at 0 % (was 62 %), 3 d 8 h before its scheduled reset."), `conversation_key:"quota_reset:<engine>"`. Once per device and detection (source key `early:<account>:<detected_at ms>`, job for 24 h), read fresh at send time and canceled when a newer detection replaced it. Same capabilities as quota pushes. NORMAL priority.
- `kind:"banked_reset"` (Claude banked usage-limit resets, only to devices with `push_protocol` 3, so an older app never spends an occasion it cannot show): `account_id`, `account_label`, `grant_label`, `reset_kind` (`session|weekly|full|fable`), `occasion` (`expiry48`: a reset with something left ends within 48 h; `use_now`: the pace advises spending it now), `resets_left`, `ends_at`, `summary`, `conversation_key:"banked:claude"`. Sent once per device and occasion (source key `banked:<account>:<grant_key>:<occasion>`, job until `ends_at`), read fresh at send time and canceled when the grant was spent, ended or the advice changed. Same capabilities as quota pushes. NORMAL priority.

#### Agent snapshot and delivery

- `GET`/`POST /companion/v1/agents` (and `GET /admin/agent-sessions`): each session adds
  - `liveness`: `ended` (the session ended), `live` (an owner connection is present and the session is not read-only; the same predicate as `presence` ∈ `working`/`listening`/`idle`), `offline` otherwise. `sleeping` (a resumable daemon conversation on a startable host) is set by the remote projection ("Hosts fleet view, approvals, starts"). `presence`, `presence_source:"connection"` and `activity` keep their shape.
  - `needs_operator`: `{kind, since, summary, …}` or `null`, first match wins: an open `pending_prompt` (any `answer_mode`) → `kind:"question"` with `prompt_id`, `prompt_version`, `answer_mode` and `choices` (labels); an unresolved notice with severity `blocker` or `critical` → `kind:"blocker"`; an attention event that is not severity-only → `kind:"attention"`, with `wait_reason:"approval"` when it is a terminal-approval wait (see *Native conversation activity*). An unresolved `important` notice (today only task supervision reporting that it stopped) asks for nothing: it stays in `notices` and the timeline, and the server does not produce `kind:"notice"` (clients still accept it). The blocker kind carries `severity` with the stored notice vocabulary (`important` < `critical` < `blocker`, as `notices[].severity`). `summary` is the question or notice summary, whitespace-collapsed and at most 200 characters, or null.
  - `active_turn_started_at`: `accepted_at` of the accepted message whose `upstream_id` is the session's `active_turn_id`, else null.
  - `last_operator_message`: `{message_id, client_message_id, created_at, delivery}` for the newest operator message or answer, else null.
- Delivery object, derived at read time from the `agent_messages` row (`services/agent-portal/delivery-view.ts`), never stored:
  `{state, reason, attempts, max_attempts:12, retry_at, waiting_for_receiver, accepted_at, read_at, processing_at, replied_at, updated_at}`. `waiting_for_receiver` is the existing send-response predicate (`queued` and the receiver not ready). `state`, first match wins:

| Condition | `state` | `reason` |
|---|---|---|
| `canceled`, `terminal_reason = withdrawn` | `withdrawn` | null |
| `canceled`, `terminal_reason = expired` | `expired` | null |
| other `canceled`, or `dead` | `failed` | `terminal_reason` (`session_ended`, `attempts_exhausted`, `refused`, `operator_inactive`, `not_delivered`); a `dead` row without one (before 0166) → `attempts_exhausted`; a `canceled` row without one → null |
| `replied_at` set | `replied` | null |
| `processing_at` set | `working` | null |
| `read_at` set | `read` | null |
| `accepted` | `delivered` | null |
| `leased` | `delivering` | null |
| `queued`, `attempts > 0` and a stored `last_error` | `retrying` (`retry_at` = next attempt) | null |
| `queued` while another turn is active (`active_turn_id` set and not this message's) | `waiting` | `busy` |
| `queued` while the receiver is not ready | `waiting` | `receiver_not_ready` |
| other `queued` | `queued` | null |

  A message whose turn ends without a reply keeps the last receipt state (`working` after `message_processing`).
- Stamps (each once, the first time wins; every stamp also sets `updated_at`): the `message_read` / `message_processing` receipts (still gated on the accepted message whose `upstream_id` is the active turn) set `read_at` / `processing_at`. An `assistant_message` or `waiting_input` sets `replied_at` on the accepted operator message named by `payload.message_id` (what `agent_receiver_reply` sends), otherwise on the accepted message of the active turn. `payload.reply_to` is an event cursor, not a message id, and is not resolved.
- `terminal_reason`: `withdrawn` (operator cancel route), `expired` (24 h TTL, at claim time or on the next send), at claim time `operator_inactive` (author missing or disabled), then `attempts_exhausted` (12 attempts while queued), then `expired`; ack `outcome:"failed"` → `refused`, ack `retry` past the limit → `attempts_exhausted`, ack `undelivered` of an accepted message → `not_delivered` (the receiver could not hand it to the model: the active turn and an answered question are released, nothing is repeated, the operator sends it again; on a lease the server never saw accepted the same ack returns the message to the queue); pending messages at session end → `session_ended`. Relay close and switching the portal off still cancel pending messages without a reason (`failed`, reason null).
- Undelivered notices (`message_canceled`, `server:message-dead:<id>`) carry `reason` and a matching `summary`: "Not delivered within 24 h; it expired.", "Delivery failed after N attempts.", "The agent refused this message.", "The session ended before this was delivered.", "Not delivered: the operator session is no longer active.", "The instruction could not be handed to the agent. Send it again if it is still needed."; without a reason the earlier text stays. The operator cancel event keeps its summary and `canceled_by:"operator"` and adds `reason:"withdrawn"`.
- Where delivery appears:
  - `GET /companion/v1/agents/{id}/events` (and `GET /admin/agent-sessions/{id}/events`): each `user_message` event payload gains `client_message_id` and `delivery`; the page gains top-level `deliveries: [{message_id, client_message_id, delivery}]`, newest first, at most 50, for the session's operator messages and answers that can still change (queued, leased, or accepted as the active turn) or changed in the last ten minutes. It is also present on a page without new events, so receipts outside the 250-event tail and changes without an event (lease, retry) are visible.
  - `POST /companion/v1/agents/{id}/messages` and `…/prompts/{promptId}/answer` (and the admin console send route) responses gain `delivery`, computed at response time, also on idempotent replays.
  - `last_operator_message.delivery` in the snapshot.
- Migration 0166 adds `agent_messages.read_at`, `processing_at`, `replied_at` (`VARCHAR(100) NULL`) and `terminal_reason` (`VARCHAR(32) NULL`).
- Offline enqueue: a message send, prompt answer or close request whose session has no owning native instance (native control or owner presence missing) answers 409 `agent_offline` ("The agent is offline. Messages cannot be queued for it.") instead of `agent_message_lease_lost`, after the unchanged idempotent replay lookup. Still 409, so 0.10.2 classifies it as before. `agent_message_lease_lost` stays for genuine lease loss on claim and ack.
- Live: the Portal publishes `agent_portal.sessions.changed {session_id}` after each committed register, heartbeat that changed state, send, answer, close, cancel, ack, and each claim that leased or canceled a message (an empty claim publishes nothing, so idle receiver holds stay idle), and after an agent event other than `progress` and `terminal_block`: receipts (`message_read`, `message_processing`), replies (`assistant_message`, `waiting_input`), attention and its resolution, naming and session end. A pure transcript event publishes nothing, because it changes no delivery, prompt, notice or session state; its companion hint comes from the event cursor ("Live"), and the admin console refreshes from the owner-state table change. A portal event head advance is attributed to the sessions whose event cursor moved and hints them; only an advance no remaining session explains drops the `sessions` hint.
- Devices without `agent_portal.reveal_transcript` (for example `viewer`) get the snapshot without transcript text: `session_name`, `task_title`, `preview`, `pending_prompt` and the read/reply cursors are null, `notices` is empty, `attention` is `{since}` (plus `wait_reason`), `needs_operator` is reduced to `{kind, since, severity?, wait_reason?}` (no `summary`, `prompt_*`, `answer_mode` or `choices`), and `last_operator_message` keeps its ids, timestamps and delivery (it never carries the message body). The same applies to daemon conversations (`services/companion/transcript-redaction.ts`).
- `/me.delivery_protocol` is `1`.

#### Rooms live view

- **`GET /companion/v1/rooms?view=live`** (`agent_messaging.read`) lists the rooms an operator can talk to now. The schema shared with the admin and agent-bridge lists accepts the value too, so those lists can be filtered the same way. A group, conference or scope room is included when both hold:
  - its `status` is `open` or `adjourning` and its `deadline_at`, if set, has not passed. `closed` (a finished workflow group), `adjourned` and `disabled` (scope rooms while coordination is off) are never live.
  - at least one non-operator member (an `engine` other than `server`) has `reachable: true`, the same live-connection predicate the `members[]` rows carry.
- **Filtering and paging.** The server builds every candidate room, filters it, sorts by `last_activity_at` descending (room id descending on ties) and then pages. Paging keeps the existing directory scheme: `offset` in, `has_more` and `next_offset` out, 50 rooms per page. A page is never short because of filtering. `active` (the default, used by the plasmoid), `history` and `all` keep their selection, order and paging.
- **Per-room fields**, added to every companion directory request that names a `view` (`active`, `history`, `all` or `live`). A request without `view` (the plasmoid, apps up to 0.10.2) keeps its exact previous output, and so do `/admin/agent-messaging/chats` without `view=live`/`view=history` and the agent bridge `chats/list` (the console list with those two views carries the counters, see "Agent sessions › Console chat additions"). All existing fields stay as they are:
  - `member_count`, `online_count`: non-operator members, and how many of them are `reachable`.
  - `working_count`: members whose session's agent activity is `working`. This is the source of the live `room_activity` frame, so the count is 0 for a room that is not `open` or `adjourning`. The field is absent when that source fails; the directory itself does not fail.
  - `last_event`: `{id, at, author_name, kind, snippet?}` for the newest canonical room event, or `null` when there is none. `snippet` is the flattened body, at most 120 characters with a trailing `…`. It is sent only to a role with `agent_messaging.reveal_content`, the grant that also guards `rooms/read`, and is omitted for an empty body. Legacy scope and conference history is not considered; `last_activity_at` follows the same rule.
  - `my_mode`: this device's room push mode (`follow`, `default` or `mute`), as returned by `GET /companion/v1/rooms/:roomId/notifications`.
- **Room message delivery.** On operator reads (`POST /companion/v1/rooms/read`, full and delta, and `/admin/agent-messaging/chats/read`), every `events[].deliveries[]` row gains `raw_status` (the bus message status unchanged, `null` when no message was queued), `accepted_at` and `updated_at`. The aggregated `status` (the undelivered reason, else the bus status) is unchanged. Agent-bridge reads keep the old rows. A delivery status change wakes the `rooms` live scope through the `agentBusMessages` watch (SV1), so the client refreshes the open room. The room push cursor (`agent_room_changes`) is not extended.
- `/me.rooms_live_protocol` is `1`. Clients on a server without it filter by `members[].reachable` themselves.

#### Hosts fleet view, approvals, starts

- `GET /companion/v1/hosts?view=fleet` — `admin.read`. Only `view=fleet` switches; no `view` (the 0.10.x APKs) or any other value returns the daemon-only `{hosts:[…]}` cards described above. Lists every visible host: server-owned (internal) hosts and temporary hosts past `expires_at` are left out, as on the console host list. Response `{generated_at, fleet_window:{open,until}, hosts:[…]}`, hosts sorted by FQDN; `until` is null while the fleet window is closed. Per host:
  - `id`, `fqdn`, `short_name` (first FQDN label), `secure`, `engines` (assigned and switched on fleet-wide; not necessarily ready on the daemon), `last_seen_at` (the console's `last_contact_at`, null when never seen or not known), `installed` (the console's `installed`: false only for a host that never reached the server, so a null `last_seen_at` alone does not mean "not installed").
  - `daemon`: `{state, slots_total, slots_free, sessions_running, startable, default_cwd}`, or null when the host has no enabled daemon (none configured, switched off, or a timed daemon past its deadline). `state` is the daemon health state (`green|yellow|red`); `slots_free` counts queued, running and stopping work of all operators against `slots_total`; `sessions_running` counts running and stopping sessions; `startable` is the same predicate as the default view.
  - `reasons`: the daemon health reasons, passed through for `installation_pending`, `heartbeat_expired`, `reconnecting`, `service_user_mismatch`, `no_engine_ready`, `engines_partially_ready`, `busy`, `host_access_blocked`, `insecure_window_closed`, `messaging_or_api_disabled`; anything else is `daemon_error`. A lost daemon connection is `reconnecting` (yellow) for 5 minutes, and for the first 5 minutes of a server start; after that it is `heartbeat_expired` (red), however the daemon ended. A daemon-less host has `[]`, an inactive one `["host_access_blocked"]`.
  - `status`, first match wins: an inactive host, or one whose daemon view failed to build (`reasons:["daemon_error"]`, `daemon:null`; the rest of the list is unaffected), is `problem`. Without a daemon: `offline` when the host has no live connection, else `no_remote_start`. With a daemon: `host_access_blocked`, `messaging_or_api_disabled` or `service_user_mismatch` → `problem`; `reconnecting` or `heartbeat_expired` → `offline`, or `problem` while another connection of the host is still live; `installation_pending` or `migration_pending` → `setting_up`; `daemon_error` or `no_engine_ready` → `problem`; `insecure_window_closed` → `no_remote_start`; `busy` or no free slot → `busy`; startable → `ready`; otherwise `no_remote_start`.
  - `access`: null for a secure host; otherwise `{open, until, fleet}`. `open` is true while the host's own window or the fleet window is open, `until` the later of the two deadlines (null when closed), `fleet` true while the fleet window is open (then only "End access for all hosts" can close it; per-host disable is 409 `insecure_fleet_window_open`). Access data follows `admin.read`, as `access` on the default cards does. Remote starts use the host's own window only: an insecure daemon host covered just by the fleet window shows `access.open:true` with `insecure_window_closed`/`no_remote_start` until its wrapper's next request stamps the host window.
  - `pending_requests`: the number of pending host-access requests from this host, or null without `hosts.activate_insecure` (the `/approvals` capability).
  - Live: the `hosts` scope covers these rows (`hosts`, `hostDaemons`, `hostDaemonSessions`, `insecureAuthRequests`, daemon presence). A non-daemon connection appearing or ending does not wake `hosts`, so `status` and `last_seen_at` of a daemon-less host refresh with the next `hosts` change or read. Fleet-window changes wake `approvals` only, so a device holding just `hosts` sees `fleet_window` and `access.fleet` change on its next `hosts` refresh.
- The default `GET /companion/v1/hosts` (no view) also leaves out internal hosts and expired temporary hosts, and reports `startable:false` for a timed daemon past its deadline (the fleet view's rule).
- `POST /companion/v1/daemon-sessions` (the start route; there is no `/companion/v1/start`): a replay with the same `client_message_id` and the same body returns the original 202 `{operation_id,session_id}` before any startability check, so a slot that filled, a closed window or a switched-off daemon after the first accepted start never turns the retry into an error. The same UUID with a different body is still 409 `conflict`. An omitted `title` without a task defaults to `Contact`; the title is part of the idempotency hash. App 1.0 always sends a localised title. The operator message written to the conversation for a contact-only start (no task) also reads `Contact`; it is not part of the idempotency hash. Errors of a first start:
  - 422 `validation_failed`: body schema (including `permission_mode:"plan"` without a task), a relative `cwd`, a Kimi prompt over 100 000 UTF-8 bytes.
  - 422 `permission_mode_engine_unsupported` (plan mode on Codex or Kimi); 409 `permission_mode_unsupported` (daemon wrapper older than cxx 0.9.146).
  - 404 `not_found`: unknown or server-owned host.
  - 403 `daemon_insecure_window_closed` (host inactive, or an insecure host whose own window is closed), `state_engine_unavailable` (engine not assigned or switched off fleet-wide), `daemon_disabled` (daemon off, past its timed deadline, or fenced for a migration), `forbidden` (agent messaging or the API switched off).
  - 409 `daemon_unreachable` (no live daemon connection, a daemon error or a service-user mismatch), `daemon_engine_unavailable` (engine not ready on the daemon, or no canonical auth on a secure host), `daemon_busy` (no free slot).
  - 503 `agent_portal_disabled`, `api_disabled`; 401/403 device and capability errors as on every companion route.
- Daemon conversations in `GET|POST /companion/v1/agents` carry `liveness` (the S5 field), set by the remote projection and never inherited from the bound Portal session: `sleeping` for an idle or waiting session that can resume on a startable host (it wakes on the next message), `ended` for a closed, failed or unknown one, `live` while its projected `presence` is `working`, `listening` or `idle` (running work with a reachable daemon or bound relay), otherwise `offline`. They also carry the other S5 fields: `active_turn_started_at` and `last_operator_message` come from the bound Portal session (null while none is bound), and `needs_operator` is derived again from the notices merged across all Portal sessions of the conversation, so a notice on an earlier binding is not lost. A daemon resume message is written as a transcript event, not as an `agent_messages` row, so `last_operator_message` and `delivery` do not track it.
- `GET /companion/v1/approvals` adds top-level `generated_at`, and each request gains `engine` (recorded with the request; `codex` for rows from before engines were recorded). The admin `GET /admin/insecure-approvals/pending` carries the same `engine` key.
- `POST /companion/v1/hosts/{hostId}/insecure/enable` audits the paired administrator and device as `actor:{admin_user_id,device_id}` in the `admin.host.insecure_enable` log and the `insecure.requested` admin event, as disable and fleet close do. The response is exactly `{host_id,enabled_until}`.
- `/me.hosts_fleet_protocol` is `1`.

#### Accounts

`GET /companion/v1/accounts` (device bearer; `admin.read` + `auth.read_metadata`, checked before and after the read like `/quotas`). `/companion/v1/quotas` is unchanged. Live: the `quotas` scope.

- **Source.** The console's account rows (`GET /admin/accounts`: listing + `pool` + `drain`), built by `ProviderAccountsService.list(engine, { decryptBodies: false })`: like every listing it never writes (since 0.9.254 removing accounts are retired by the write paths and the `provider-drain` owner worker, not by a listing) and no credential body is read or decrypted. Without a body the row loses the Claude plan name, the Codex e-mail when `provider_email` is empty, and the access expiry of a Claude/Codex head whose metadata lacks it; such a head reads `login_health: unchecked` ("Sign-in not checked"), never `ok`. The default `list()` and `GET /admin/accounts` are unchanged.
- **Derivation.** `api/src/services/account-view.ts` is the one rule source for the API and the console: the console's `frontend/src/lib/components/accounts/account-state.ts` imports it and adds the words, while this route emits the codes; `test/unit/companion/accounts-parity.test.ts` runs the same rows through both. Engines switched off fleet-wide, and engines without an account, are omitted, so `engine_off` is never sent. Pace comes from the owner pace cache only (`null` while it is cold after a boot; the pace worker fills it), so this read never computes pace either.
- **Response.** `generated_at`; `attention {level: none|warning|critical, count}`: `critical` when an engine's pool is `logins_attention` or `no_usable`, `warning` when any pool is not `ok` or its pace is `too_hot`; `count` = engines needing attention. `engines[]` in fleet order (codex, claude, grok, kimi):
  - `engine`, `ceiling_percent` (the hand-over ceiling the console's Cooldown uses, `drain_ceiling_percent`; null for Grok), `stops_open` (open quota stops of the engine).
  - `pool {code, tone: ok|warning|danger, count, accounts, usable, with_headroom, avg_short_percent, avg_weekly_percent, short_reporting, weekly_reporting, least_used {account_id, percent|null}|null, usage_line, draining_account_ids}`. `count` is the N of "N logins …" (or the high accounts for near quota); `logins_unchecked` counts only enabled accounts whose access token expired and whose renewal by the server failed (`loginUnchecked`, decision D-10 as refined 2026-12-15), every other unproven login, a planned or pending renewal included, heals by itself and leaves the pool `ok`. `usage_line` is the console's muted header line as numbers, null where the console shows none: `{window: weekly|short|null, percent, reporting, of, least_used, unread}` renders "Weekly 60% avg (1 of 2) · Least used Bay 15% · Private: not read since its reset"; `window: null` is "No usage reported yet". `least_used {account_id, percent}` is only an account with a current reading and an OK login, named only when there is a choice (two read accounts, or none unread beside it), else null. `unread [{account_id, reason: reset_passed|never_read}]` lists the usable accounts with an OK login but no current reading (a window past its reset scores as no reading, never as its old figure or 0 %), in the order to show them ("not read since its reset", then "no reading yet").
  - `pace {verdict: room|on_course|tight|too_hot|no_data, confidence: normal|low, since, with_room, counted, computed_at, action, dry_from, unused_points, paced_accounts} | null`. `too_hot` is the server's `hot` (a shortage within 24 h or before the weekly reset, decision D-17) and the only warning verdict; `tight` is its own word, neutral. `action` is the server's `text.action` for a dry forecast (`hot`, `tight`), null otherwise. Apps older than the `tight` word read it as no known verdict. The figure behind the word: `dry_from` (when the pool is full; `too_hot` and `tight` only), `unused_points` (quota that expires unused, in points of one account; `room` only), and `paced_accounts`, how many accounts the forecast covers. Apps that do not know them show the word alone.
  - `accounts[]` in the console's order (`sortAccounts`: by the next long reset — weekly, Grok's billing period — soonest first, accounts without a known reset (paused, removing, unlimited, unread or past) last, then by name; `rank` carries the urgency): `id`, `name` (`displayName`), `email` (provider e-mail or null), `label` (the stored label, null when it is a default label like "Claude 1"), `state`, `unlimited`, `rank` (0 attention, 1 paused, an expired access token whose renewal failed, or near quota, 2 other), `login {code, tone: warning|danger|neutral (an OK sign-in is `neutral` since 2026-12-15; older servers sent `success`), proof_gap: bool, proof_gap_code, checked_at, rejected_host, access_expires_at, ends_at, renewal, sign_in}` (`ends_at`: a working sign-in that ends for good within 3 days, else null; the clients warn and offer a new sign-in, also on every console row by its own `refresh_expires_at`) (`renewal`: the row's `renewal` with `state` judged at `generated_at`, or null; a planned renewal keeps `code: unchecked` with tone `neutral`, and the console words it "Renews at {time}" / "Renewal pending", status-terms `sign_in.renews` / `sign_in.renewal_pending`), `usage {code, until, target_percent, weekly_percent, waiting_reason} | null` (null: idle, removing or engine off), `sessions {count, hosts: [short host name], runner}`, `in_use`, `near_quota`, `pool_covered`, `usable`, `score`, `windows[]`, `note: unsupported|no_reading|waiting|null`, `server_read` (Claude: `read_by_server` when the newest reading came from the server's own read after a reset, else why that read failed: `no_window|access_expired|no_credentials|rejected|unavailable`; null otherwise), `pace_mark` (points ahead (+) or behind (−) linear pace on the long window, null when not counted or when its pace is assumed) and `pace_mark_kind: ahead|behind|on_pace|null`.
  - `windows[] {slot: short|long|extra, kind: five_hour|weekly|monthly|period|emulated|month_total|month_code, label_hours, emulated, used_percent|null, level: ok|warn|critical|none (≥ 80 warn, ≥ 95 critical, as the console bar), resets_at, reset_passed, observed_at, stale, reading_age {value, unit: min|h|days}|null}`. No reading is `used_percent: null` (show "—", never 0 %); Kimi's month totals are `extra`.
  - `scopes[] {id, host_id, host_short_name, account_id, bound_reason, pending_switch_account_id}` for live host scopes.

Account read-model additions (`account_actions_protocol: 1`, all additive, on every `accounts[]` entry; `reserve_percent` keeps its meaning, the pool's effective reserve):

- `drain`: `null` or `{target_percent, overdrive, phase: open|queued|waiting|returning|ended, started_at}` (the console's drain view; `overdrive` is `false` when absent).
- `drain_min_percent`: `50` (the minimum drain target). `drain_max_percent`: the highest target, `null` where no drain is possible (Grok without a weekly billing period). `drain_overdrive_max_percent`: the highest target with overdrive, `null` without a reserve to run into.
- `reserve_configured_percent`: the stored reserve, 0..50 (the value the app edits). `reserve_suspended`: `true` while an active overdrive drain suspends it. `reserve_releasing`: `true` while the reserve is being released before the weekly reset (`reserve_percent` is then below `reserve_configured_percent`).

#### Account actions

The app drives the account controls the console already has. Rename, remove, sign-in, pool policy, scope switch and the fleet limit stay console-only. The logic is shared with the console routes (`api/src/services/account-actions.ts`), so answers, status codes and errors (404 unknown or removed account, 409 `account_drain_*`, 422 target below the minimum or above the maximum) are the console's.

Every route is device bearer and needs **both** `auth.read_metadata` and `auth.manage` (403 `capability_required` otherwise). The audit actor of every row it writes (account update, drain start/stop, verify proof, `quota.policy.updated`) is `<admin e-mail> via app device #<device id>` (the user's name when there is no e-mail). Bodies are strict: an unknown field is a 422.

| Route | Body | Answer |
|---|---|---|
| `PATCH /companion/v1/accounts/{id}` | `{state?: enabled|paused, reserve_percent?: int 0..50}` (no `label`, no `removing`) | as `PATCH /admin/accounts/{id}`: `{status, state, state_changed, reserve_percent, reserve_changed}` |
| `POST /companion/v1/accounts/{id}/drain` | `{target_percent?: int, overdrive?: bool}` | as admin: `{account_id, drain, superseded?}` |
| `DELETE /companion/v1/accounts/{id}/drain` | none | `{account_id, drain}` |
| `POST /companion/v1/accounts/{id}/verify` | `{}` (may be empty) | as admin verify: `{account_id, verification_state, reason, probe, live_check, usage}` |
| `GET /companion/v1/accounts/{id}/quota-policy` | none | `{defaults, override, effective}` |
| `PUT /companion/v1/accounts/{id}/quota-policy` | `{policy: QuotaPolicy | null}` (no `emulation`; `null` returns to the engine default) | as the GET, after the write |

Login codes, evaluated in this order (console `accountStatus`; the row status shows "OK" for `ok`):

| `login.code` | Console label | Condition |
|---|---|---|
| `removing` | Removing | `state == removing` |
| `rejected` | Sign-in needed | `login_health == rejected` |
| `failed` | Sign-in failed | `login_health == failed` |
| `paused` | Paused | `state == paused` |
| `engine_off` | Engine off | engine switched off (never sent here) |
| `pending` | Not verified yet (tone `neutral`) | `login_health == pending` |
| `limit` | Usage limit reached | provider refusal holds (one-part status only; never sent here, the row carries it as `usage.code: cooldown_refused`) |
| `in_use` | Sign-in in use (tone `neutral`) | `login_health == unchecked`, and evidence the login works (console `loginInUse`, server `account-view.ts`): enabled, `verification_state == verified`, no `refresh_state: login_required`, `refresh_expires_at` not passed, at least one session on a real host (the runner, host 0, does not count), `login_checked_at` within 6 h 15 min (the verification worker's longest re-check interval plus 15 min grace, `account-login-health.ts`), and `proof_gap` either `access_expired` with a known `access_expires_at` no more than 20 min in the past, or `check_stale`. It is still not proven and never a switch target; it is not counted in `logins_unchecked` and ranks 2 |
| `unchecked` | Sign-in not checked (tone `warning` only for an enabled account whose `proof_gap` is `access_expired` and whose `renewal.state` is `failed`, `neutral` otherwise; with a planned renewal the console reads "Renews at {time}" or "Renewal pending") | `login_health == unchecked` (and not `in_use`) |
| `unproven` | Sign-in not recently checked (tone as `unchecked`) | login OK but `proven: false` |
| `ok` | Sign-in OK (tone `neutral`: the normal state is plain words, contract `sign_in.ok`) | otherwise |

Usage codes (console `usageState`): `cooldown_refused` (Cooldown, `until` = back), `draining` (Draining, `until` = ends), `drain_waiting` (Draining, `until` = back when known), `drain_queued` (Drain queued), `drain_done` (Drain done, `until` = done), `cooldown_ceiling` (Cooldown at or over `ceiling_percent`, `until` = latest reset over it), `reserve` (Reserve: only the account's quota reserve puts it at `ceiling_percent`, the raw use is below it; `until` = latest reset over it), `active` (Active). Rows carry `reserve_percent` (0 without a reserve); the app can mark `100 - reserve_percent` on the provider windows. Pool codes (console `poolState`): `logins_attention` ("N logins need attention"; a rejected or failed login, never one of an account in state `removing`), `no_usable`, `logins_unchecked` ("N logins not checked"; only a failed renewal counts, an `in_use` login or a planned renewal is not counted), `pool_near_quota`, `near_quota`, `ok`.

## Agent Wake / Cron schedules

- `GET /admin/schedules` — paginated definitions (`limit` 1..200, default 100; `after=next_cursor`), without prompts. Each carries `last_run: {status, reason, at}|null` (the newest run, `reason` is its last error code and `at` its due time). Each also carries `needs_operator: boolean`, and the response a top-level `needs_operator: number` counted over every wake-up rather than the page: a wake-up stuck until an operator acts, either paused with `recovery_limit_reached` or switched on with a newest run `blocked` by `schedule_host_not_persistent`, `native_session_missing` or `schedule_transcript_missing` (`services/schedules/attention.ts`; the Overview's Needs you and Chatty's starters read it with `limit=1`). Requires `agent_messaging.read`; an HTML request serves the SPA.
- `GET /admin/schedules/:id` — definition including prompt and latest 100 executions. Requires `agent_messaging.read`.
- `POST /admin/schedules` — create; requires `agent_messaging.manage`.
- `PATCH /admin/schedules/:id` — partial update with required current `version`; stale versions return `409 schedule_version_conflict`. Requires `agent_messaging.manage`.
- `DELETE /admin/schedules/:id` — soft-delete with JSON `{version}`; cancel queued work, retain accepted work and history. Requires `agent_messaging.manage`.
- `POST /host/agent-sessions/:id/schedule-policy` — bridge-authenticated current-session watchdog policy. Returns nullable `progress_timeout_seconds` and binding generation; requires a current unexpired bridge, eligible host/engine, enabled persistent schedule, active work and no open operator prompt. This never grants remote PID control.

MCP exposes `schedule_list`, `schedule_get`, `schedule_create`, `schedule_update`, `schedule_delete` to authenticated fleet hosts. Every eligible agent may manage all fleet schedules, with actor IDs in audit records. The managed `wake-cron` Skill is shared across Codex, Claude, Grok and Kimi and ships with the API image.

Create fields: `name`, stable `target=agent:<uuid>`, `prompt` (max 30000 UTF-8 bytes), `kind=once|cron|interval`, exactly one corresponding timing field (`at` future RFC3339, `cron` five fields, `interval_minutes` positive integer), `timezone` (default Europe/Berlin), `enabled` (default true), `persistent` (default false), `progress_timeout_seconds` (60..604800, required only for persistent recovery). PATCH accepts changed fields plus version; switching timing kinds must clear obsolete timing fields. Invalid combinations fail validation.

A persistent schedule needs the target address's recorded native session (`last_upstream_session_id` with `continuity: native`); without one, create or switch is refused with 422 `validation_failed` and a message saying so. An agent started with `agent_spawn` records it only when its first turn ends (its operation result then carries `upstream_session_id` in `agent_spawn_status`); the server does not learn it earlier, so create the persistent schedule after that.

Each run snapshots `persistent`, `progress_timeout_seconds`, `max_recovery_attempts` and the prompt when it is minted. When the wake is staged and the target address holds an open plan role while `plans_enabled` is on, the delivered message is that prompt plus a blank line and the address's current `PLAN/1` brief, rendered at staging (card #2 D10); the stored prompt is never changed. Watchdog, quota-switch and auth-switch continuations are wakes and carry it the same way. A PATCH of an enabled schedule that changes any of them replaces every pending run nothing executes yet (`waiting`, `queued`, `recovering` or `capacity_wait`, with no leased, accepted or reboot-held delivery): the run is `canceled` with `last_error: replaced_by_update`, its queued delivery is canceled, and `next_due_at` becomes the update time if it was later, so the next tick mints the replacement under the new policy at once. An explicit update thereby also starts a new recovery counter, as re-enabling does. Leased and accepted work keeps its snapshot. Runs are single-flight: while one is pending no new run is minted and `next_due_at` may lie in the past; that marks the one coalesced follow-up still owed, not a stalled schedule.

Ordinary schedules await a live receiver; their messages can never be claimed by a headless relay. Explicit persistent schedules use the per-user cxx-agent worker and exact native-session resume adapters for all four engines; they exist only for agents on persistent hosts, and creating or enabling (`enabled` and `persistent`) a schedule whose target agent's host is not persistent is refused with 403 `schedule_host_not_persistent` ([host runtime policy](host-runtime-policy.md)). No transcript means blocked, never a fresh-session fallback. A wake has no queue TTL (its delivery's `expires_at` is 9999-12-31): for an ended agent without a running host worker it stays queued until it is claimed or its run is canceled (pause, delete, a policy update, or the agent-gone sweep below). A wake for an ordinary daemon helper that is `closed` (an operator stop or the idle timeout) is never claimed, so its run is `blocked` with `last_error: daemon_session_closed` instead, and a wake still queued when the helper closes is canceled with it; the next due time tries again ([Standing agents](#standing-agents)). No host power-on is performed. Every interval wakes healthy idle sessions too; one unfinished execution per schedule coalesces downtime and busy intervals into one follow-up. Bus FIFO, process writer locks and binding/lease generations prevent concurrent native writers.

The owner schedules indexed due obligations and serializes durable commands. Payload and recovery policy are snapshotted per execution. Recovery after ambiguous crash may repeat external effects and is visibly counted. Capacity failures wait at least the configured interval (five minutes for cron/once); recognized structured provider retry/reset hints and a reset the quota hook recorded extend that wait. This includes a persistent wake whose accepted turn the provider refused at a usage limit; it runs again as a fresh delivery of the same run (see Work outcomes and recovery below). No implicit engine switch. Spring nonexistent fixed-hour Cron times are skipped; repeated autumn local times run once. Pause/delete cancels queued work and future recovery but leaves accepted work running.

The wrapper observes native output and Linux process activity. Only the wrapper that created a process may stop it, after an explicit progress timeout and a fresh policy/binding check; TERM precedes KILL by ten seconds. Active child tools count as ongoing work, and a wrapper heartbeat does not count as progress. Idle sessions and open operator prompts are protected. Linux /proc is required for automatic hang termination; other platforms retain crash/capacity recovery without guessing process health. Fleet API/messaging/engine and host gates remain authoritative. The UI shows waiting, queued, leased, accepted, completed, recovering, capacity_wait, blocked and terminal error states; acceptance alone is not successful task completion.

### Work outcomes and recovery (execution contract v2)

Wrappers advertise `execution_contract_version: 2`. Newly queued requests,
conference TASK dispatches and wakes wait for a compatible adapter; informational
traffic remains compatible. The worker and
live/listen adapters confirm durable acceptance before exposing work. Missing native
transcripts stop ordinary jobs too: replacement requires an explicit operator request,
then `agent_fresh_start_approve(message_id, version, reason)` with the MCP operator bearer
and an authenticated host, or the signed-in admin fresh-start action. A normal host or bridge
credential cannot discover or invoke the approval tool. MCP records `operator:host:<id>`
as the actor, while the admin action identifies the signed-in administrator. Grants are bound to the message and target binding, consumed once on acceptance,
and forbidden for schedules. Ordinary ambiguous executions are never automatically rerun.
An approved replacement receives a new default 24-hour queue TTL and a fresh
delivery-attempt budget, even if the original message expired while awaiting the
operator. Repeating the same approval preserves that deadline and budget; it
does not extend them. Prior terminal timestamps are cleared for the new execution.

MCP operator authentication requires the HTTP Bearer scheme. A raw Authorization value uses the existing host credential path. The same validated capability applies to host resolution, communicator admission and tool dispatch.

**Ambiguous results.** A native-turn interruption or a relay's terminal `ambiguous`
report can leave accepted work `ambiguous`. The [reconciliation procedure](#reconciling-ambiguous-work) applies even when
the original transcript continues and its resource claims are valid. Ambiguity is
not a new execution grant; retained claim identity alone cannot restore acceptance.

`agent_conf_join` and `agent_conf_say` release only the
matching room's informational delivery. They preserve held work and messages
from other rooms. Rejoining preserves a dispatched member's state and deadline;
progress updates do not reopen its seat for another task. A session work reply
requires `claim_id` from its durably accepted delivery, including when no
explicit result is supplied (which records `unknown`). Missing claims or work
not yet accepted are rejected; old receipt retries still verify the stored result.
Portal acceptance rejects an expired 30-second claim before maintenance runs;
receipt retries must match the accepted owner, outcome and upstream ID.
Automatic `agent_listen` also requires a registered peer source: healthy Portal
transport alone returns `receiver_unavailable`, with `peer_source_unavailable`.

`agent_task_result(message_id, task_result)` completes accepted work; `agent_reply` may
include the same result and completes work atomically with the reply. A claimed reply
with `delivery_class: progress` and no `task_result` is a non-terminal status update:
the work stays `accepted` and held, so later progress and the real result still succeed
(the wrapper sends `progress` even without negotiated `queue_delivery_v1`). An explicit
`coordination` reply without a result is refused before sending on held work (session API
returns 422). Send the question with `agent_send` to the requester using the same
`conversation_id` and `delivery_class: coordination`. Other result-less replies finish as `unknown`.
A coordination question that is not accepted work is answered with `agent_reply`. A reply
to a `coordination` message that sets none of `delivery_class`, `delivery_timing`,
`coalesce_key` and `related_work_id` is itself `coordination`. Only `agent_request`
(kind `request`), `task` and schedule messages create work; a plain `agent_send` message
carries a delivery claim but no work, so `task_result` on its reply answers 422
`validation_failed` ("Task result requires claimed work ...") and the sender must resend the
instruction with `agent_request` to receive a structured result. A result contains
`status` (`succeeded|failed|blocked|unknown`), `summary` (4096 UTF-8 bytes maximum) and
optional `evidence` (up to 20 `{description, reference}` objects). Bodies are encrypted;
metadata lists only the status. Per-claim writes are idempotent; a different result conflicts.
A reply or ack that finishes work returns the recorded outcome additively as top-level
`task_result: {message_id, claim_id, status, summary, stored_at}` (also on an idempotent
retry; `stored_at` is when the result was first stored). The reply receipt's
`message.task_result_status` describes the reply row itself and stays null; read the
outcome from `task_result`. The `cxx-agent` MCP finishes work once: after `agent_reply`
or `agent_task_result` has finished it, a later `agent_task_result` for the same
`message_id` in that process returns `already_recorded: true`, `recorded_by` and the
recorded `task_result` when the result is the same, and fails with
`agent_task_result_conflict` naming the stored status when it differs; nothing is sent
again.
A work reply without `claim_id` is refused from the work's own state, for every engine
and on both reply paths. The MCP adds the claim by
`message_id` only while the process that received the delivery holds it, so this
happens when a busy peer reads a still-queued request with `agent_message_get` and
answers before its receiver delivers it, or answers again after finishing it:
- `queued`/`leased`, never accepted: 409 `agent_task_result_not_accepted` with
  `extra.state`. Reading does not accept work; the receiver delivers it at the next
  turn boundary (`after_turn`), or `agent_accept` accepts a queued one now. Then
  report the result once, without redoing the work.
- already finished: 409 `agent_task_result_conflict` with `extra.state` and
  `extra.task_result_status`, naming the durable result. Nothing is sent; follow-ups
  go to the requester with `agent_send` in the same conversation.
- accepted and unfinished: the earlier refusal (422 "Task result requires the accepted
  delivery claim", or 409 `agent_task_result_not_accepted` without a result),
  saying to pass the original `claim_id` or, without it, to send the measured outcome
  with `agent_send` instead of rerunning the work.
- canceled or ambiguous: unchanged (`agent_task_result_canceled`, or the ambiguous-work
  procedure below).
`agent_task_result` in an MCP process that holds no such delivery is refused locally
with the same guidance and posts nothing. A SUPERVISOR/1 "durable result (succeeded)"
notice always comes from an explicit stored result: a result-less reply records
`unknown`, never `succeeded`.
While a held delivery's `agent_reply` or `agent_task_result` is unconfirmed, the MCP only
retries the exact same arguments. A definite refusal of a reply (400, 404 or 422, for
example a `related_work_id` that does not belong to the recipient) stored nothing, so the
caller may correct the arguments and reply to the same `message_id` again under the same
`client_message_id`; a task result is freed only by 400/422, because a 404 on its ack
names a lost claim. A 409, a 5xx or a transport failure keeps the original arguments
pinned until `agent_listen` confirms them.
Native background final output is one JSON object with `content` and `task_result`.
Missing/invalid reports, listening and successful process exit never imply task success.
These are agent-reported outcomes, not independent verification.

Persistent schedules optionally accept `max_recovery_attempts` (null: unlimited).
Retries double from the base interval, cap at max(base, 1h), add 0–20% positive jitter
and honor later provider reset times. Three failed recovery attempts raise a warning;
exhausting the limit pauses the entire schedule with `pause_reason: recovery_limit_reached`.
Explicit re-enabling starts a new run and counter; history remains. Domain failure alone
never starts recovery. An accepted wake whose execution then ends without a
task result (delivery `ambiguous`, `dead` or `expired`) is settled with that status and
`last_error`, not re-driven, so it does not hold the schedule; the next due time wakes the
agent again. The daemon relay can report that end even after the native child's session
finished `failed`, and the next wake also resumes an ordinary daemon helper that the failed
run left `failed` or `unknown` ([Standing agents](#standing-agents)).
One exception: a persistent wake (no watchdog, schedule enabled) whose accepted turn ended
`ambiguous` at a provider usage limit runs again after the reset. The evidence must belong to
that turn: the relay's `last_error_code: schedule_capacity`, or a reset the quota hook recorded
on the run (`quota_recovery.reset_at`) that was still ahead when the wake was accepted. The relay
reports `schedule_capacity` and a retry time only from the engine's typed error events (Codex
`turn.failed`/`error`, Claude a result with `is_error`, Grok and Kimi `error`), never from text the
model or a command printed. It reports the same when the launch itself was refused with
`quota_emulation_limit` because no account has budget left: the wrapper records that refusal and
its `retry_not_before` for the relay, and no engine was started. The run
waits in `capacity_wait` until the latest of its backoff, the relay's `retry_not_before` and
that reset, passes the quota gate, and then gets a fresh delivery of the same run: a new
message and conversation, with the run's `message_id` moved to it; the failed delivery stays
as history. Each such retry counts against `max_recovery_attempts`, and the failed turn's side
effects may repeat. A `once` schedule (an operator's quota-stop resume) is retried the same way.
Without such evidence, or after `dead` or `expired`, the wake is settled as above.
Watchdog schedules keep their accepted run until the watchdog ends. Pause/delete prevents pending attempts while accepted work continues.
The canonical fleet AGENTS guidance and shared Wake / Cron Skill describe these rules.

Stale wake-ups retire themselves. Every 10 minutes the schedules worker sweeps schedules
(not watchdogs) whose target agent has been gone for 24 hours — the same grace an agent
name stays reserved: its session ended or its bridge expired, or the address is archived
or missing. A finished one-shot (`once`, no further wake) is deleted 24 hours after its
last run; a recurring one is paused with `pause_reason: agent_gone` and its waiting work
canceled (Enable restores it). An unfinished one-shot whose agent is gone is deleted too.
Persistent schedules are left alone while their address exists, since resuming a dormant
agent is their purpose: neither paused nor deleted, even while a one-shot's run waits (a
quota stop's resume can wait out a weekly limit). Actions are recorded as
`schedule.expired` / `schedule.paused_agent_gone` admin events by `system:sweep`.

- `POST /admin/agent-messaging/messages/:id/fresh-start` — requires agent_messaging.manage; closed body `{version, reason}`, authorizes one ordinary replacement session after native_transcript_missing. Wakes are rejected; version conflicts return 409; repeated identical approval is idempotent.
- `POST /admin/agent-messaging/messages/:id/discard` — requires agent_messaging.manage; closed body `{version, reason}`; the other way out of the fresh-start queue. Work counted by `needs_fresh_start` becomes `canceled` with no grant, so nothing can run it; the row, its `execution_version` and `last_error_code: native_transcript_missing` stay. Returns `{message_id, status: "canceled", discarded_at}` and records an `agent_messaging.fresh_start.discarded` admin event carrying the reason. Work outside the queue returns 409 `agent_fresh_start_not_blocked`, granted work `agent_fresh_start_already_granted`, a stale version `agent_execution_version_conflict`; repeating a discard that landed answers the same.
- Delivery ACK bodies additionally accept `task_result` only with `outcome: completed`. Session replies accept `claim_id` and `task_result`; relay replies accept `task_result`. Atomic result/reply/transport updates reject stale claims and binding generations (one exception: a relay's terminal `ambiguous`/`dead` ACK of accepted work, see [Remote daemon route inventory](#remote-daemon-route-inventory)). Reveal includes encrypted report history through the existing reveal-content capability.

A result-only peer completion also queues one correlated reply containing its summary in the same transaction; wakes produce no peer reply. Retrying the same result never queues a second summary.

#### Reconciling ambiguous work

This procedure applies to Codex, Claude, Grok and Kimi. It reconciles evidence with the
requester/operator; it does **not** formally complete the original bus request.
There is no general agent or admin operation to attach a new late result to an
interrupted ambiguous execution or restore its acceptance. The one exception is
automatic: a restarted relay worker reports the runs its predecessor had finished
(see `relay_instance_lost`).

A receiver's explicit
`ambiguous` ACK with `native_turn_interrupted` retains the original
claim, accepted timestamp and owner. The wrapper reports that code when it
observes `user_stop`; the code alone does not prove who interrupted the turn or
whether application effects occurred. Neither the same transcript nor a valid
resource claim overrides the bus result gate. Depending on which gate fails,
reporting returns `agent_messaging_lease_lost`, `agent_messaging_binding_stale`
or `agent_task_result_not_accepted`. The last error explains the reporting
procedure for interrupted ambiguous work. Repeating acceptance cannot make it reportable.

1. **Original executor: inspect without replay.** Read `agent_self` and
   `agent_message_get({message_id})`. Keep the original delivery's message and
   claim UUIDs, native session ID and binding generation; do not mint a new claim.
   Record the current `message.status`, `execution_version`, `accepted_at`,
   `ambiguous_at`, `last_error_code` and `message.task_results`. Read the actual
   artifacts and external effects needed to distinguish succeeded, failed,
   blocked and unknown. Continuing the transcript is not evidence of completion.
   A result already stored for the original claim is an immutable receipt: a lost
   ACK permits retrying the identical result under still-valid original authority,
   never rerunning the work or replacing that result.
2. **Original executor: deliver the evidence separately.** For an ambiguous row
   without that result, stop retrying `agent_reply`, `agent_task_result` or
   acceptance. Send an informational `agent_send` to the original requester's
   canonical `agent:<uuid>` with the original `conversation_id` while it is open.
   Use a stable `client_message_id` and preserve it on an uncertain retry. Include
   the original message/claim/session IDs, observed error/state, measured outcome,
   artifact/commit/test references, external effects and anything still running
   or unverified. State: "Out-of-band outcome; original request remains ambiguous."
   If the conversation is closed or the requester unavailable, report through the
   existing operator conversation instead. Do not create replacement work merely
   to obtain a successful result receipt.
3. **Requester/operator: verify and record the decision.** Read the original row
   and evidence, then record acceptance of the measured outcome in the existing
   task conversation or work record. An empty `task_results` still means no formal
   result was stored. If evidence is insufficient, retain `unknown` and name the
   missing verification. A new execution requires an explicit decision after
   accounting for the original executor and possible external effects. Only an
   authorized owner/admin can call
   `POST /admin/agent-messaging/messages/{id}/redrive`; it creates a **new** queued
   message linked by `redrive_of_message_id`, can repeat effects, and does not
   repair or complete the old row. Read back the returned message; an uncertain
   response is not permission to redrive again. Schedules use their own recovery
   policy. Fresh-start approval is only for confirmed `native_transcript_missing`
   (the relay searched the engine's session store before the launch and the
   transcript was not there), not this interruption case. Resource-claim resolution is separate and does
   not settle the bus request.

The separate cancellation path can preserve a late result from the exact
accepted original delivery after `cancel_requested_at`; it does not grant
general interrupted-work reconciliation. Never cancel a conversation to gain
that exception. Stored-result retries remain immutable in both paths.
Progress on canceled work returns 409 `agent_task_result_canceled`, with the
message state and cancellation reason in both its text and `state`/`cancel_reason`
fields, after the original delivery claim and binding have been checked. The
error explicitly forbids continuing, reaccepting or rerunning the work; it does
not alter the separate exact-delivery result receipt exception above.

A canceled conversation takes no reply, and each answer says what became of it
(feedback ee3a871d). `canceled_by` (`agent:<id>`, `admin` or `system:<cause>`),
`canceled_by_name`, `canceled_at` and `cancel_reason` are in all of them:
- `reply` to accepted work answers 200 with `delivery_suppressed: "conversation_canceled"`,
  `reply_stored: false`, `reply_delivered: false`, the recorded `task_result` and a
  `delivery_note` in words. `message` is the canceled request, not a reply. The requester
  gets no message; it can read the outcome with `agent_message_get`. The `cxx-agent` MCP
  returns this as an error that starts with `conversation_canceled:` and releases the work.
- the completed ack of `agent_task_result` answers 200 with the same fields except
  `reply_stored`/`reply_delivered`. A completed ack without a result, which cxx sends after
  each reply, leaves an outcome that is already recorded as it is.
- `reply` to mail that is not work, or to work finished before the cancel, answers 409
  `agent_messaging_conversation_canceled` with `reply_stored: false` and
  `reply_delivered: false`; nothing is stored.
To reach the peer after a cancel, send without `conversation_id`: that opens a new conversation.

Git Director registrations require absolute worktree, repository and common-directory paths (`git rev-parse --path-format=absolute --show-toplevel --git-common-dir`). A correct re-registration supersedes earlier mappings for that host/path and withdraws their queued requests while retaining history. A live lease on an earlier mapping blocks reassignment. Join/list/merge/release never select an arbitrary legacy duplicate: `git_director_worktree_ambiguous` requires explicit re-registration with the correct clone facts. Superseded rows cannot be revived by path lookups.

Missing merge-claim errors name the registered Git common directory and target
branch, count missing path claims and show at most three path examples. One path
claim on the actual worktree root (or a parent) covers its changed files. Error
metadata bounds `missing` to four resource examples, with `missing_total`,
`missing_path_count`, `missing_omitted` and `covering_path`; callers must not treat
the example list as an exhaustive resource inventory.

## German launch names and translation

With Agent Messaging enabled, each new managed Codex, Claude, Grok or Kimi
launch gets a random free German female given name from the server's pre-filled
pool of 664 names (including Claudia, Tanja, Jessica and Paula). A new launch
avoids names that look or sound like one another agent holds (Rosalie and
Rosalia) as long as a distinct name is free. Allocation is transactional and
idempotent for a launch ID. The session title is `(Claudia) Task title`; the
task title is preserved separately.

New conversations receive a name; resuming the same native transcript restores
its original recorded name and UUID, including picker/continue resumes discovered
by the receiver. Same-launch bridge recovery preserves its confirmed name. Exit
or bridge expiry starts a 24-hour quarantine; offline presence alone does not.
A resume can reclaim its own name during quarantine or after expiry while free.
If the name belongs to another agent by then, the resume keeps its UUID, address and
history, continues under a fresh name and is told so. Names remain
reusable after 24 hours, so keep UUIDs for durable references. Existing renamed
identities restore their earliest surviving name on their next native resume.
Messaging-enabled launches require a confirmed name before
starting the native provider. Registration advertises `launch_identity_version: 1`;
an exhausted pool returns `agent_name_pool_exhausted` and rolls back allocation.
Older wrappers can still receive `name: null`; names are never duplicated.
Legacy records remain unnamed until launch registration.

`cxx agent translate Claudia` prints the canonical UUID;
`cxx agent translate <uuid>` (also `agent:<uuid>`) prints the current/latest
name. Add `--json` for name, UUID, address, launch ID, active/ended status and
quarantine timestamps. Outside a managed launch it uses the installed signed
host configuration without registering a launch. Inside one it uses the
private session broker. MCP exposes `agent_translate` with `{value: string}`.
Names are case-insensitive; German umlauts accept their `ae`/`oe`/`ue` spellings.

Message/request recipients and conference invitation recipients accept names
directly. Accepted messages and invitations persist the resolved UUID and
historical names, including receipt retries after reuse. An expired unassigned
name returns `agent_name_not_found`; UUID lookup still returns its latest
historical assignment. A name always resolves to its current holder, never to
an agent that carried it earlier, because names are reused. When a name lookup
fails, the 404 message and `former_holders` (`[{name, uuid, address}]`, newest
first, at most five, only reachable agents outside internal hosts) say which
agents held that name before and what they are called now, so the caller can
pick a UUID deliberately. Sends and invitations that name a recipient return the
same hint and still deliver nothing. Manual aliases cannot claim pool names; pre-existing
alias collisions keep the affected name out of allocation.

External clients (see [external-clients.md](external-clients.md) → Name
reservation) carry their configured name as a fixed launch name. It is never
allocated to a fleet session while the client is enabled, a fleet hold on it is
released (a live holder gets a fresh name) when the client registers, and a name
lookup resolves to the client first. A lookup also prefers a holder on an
eligible host over a stale same-named holder on an ineligible one. A standing
agent's name (see *Standing agents*) is reserved the same way, without the
24-hour quarantine, for as long as it is marked.

Read-only lookup surfaces (all use the same resolver):

| Endpoint | Authentication | Input |
| --- | --- | --- |
| `POST /host/agent-messaging/translate` | Host API key and host/IP/window policy; an active assigned engine | `{value: string}` |
| `POST /host/agent-sessions/:id/agent-messaging/translate` | Session bridge token | `{value: string}` |

Response: `{name, uuid, address, session_id, status, started_at, ended_at,
cooldown_until, direction}`. `direction` is `name_to_uuid` or `uuid_to_name`.
Messaging and target-host/engine eligibility gates apply to every surface.
Receiver registration also returns nullable `identity` (version 1, name, UUID, address,
launch/native session IDs, engine and binding generation). Wrappers use it to
refresh provisional picker identity and bridge recovery immediately. Historical
assignments remain available through `agent_self.previous_names`.
Launch registration adds `address.name` and `name_status`
(`assigned|unavailable`); agent-address projections add nullable `name`.
Session snapshots add nullable `launch_name`, `task_title`, `session_name`.

#### Host-scope agent inventory (read-only)

`POST /host/agent-messaging/list` lets an operator shell outside any managed
lifecycle enumerate the agents registered on its own host. Authentication is the
host API key with host/IP/window policy (an insecure host needs an open window).
The body is closed: `{engine?: "codex"|"claude"|"grok"|"kimi", include_offline?: boolean}`
(default `true`); `scope`, `host_id`, `limit` and `offset` are rejected with 422,
because the key authenticates exactly one host and the listing is pinned to it.
It sends, claims and renews nothing.

Response: `{scope: "host", read_only: true, enabled, host_id, fqdn, observed_at,
total, addresses[]}`. `enabled` reflects the messaging master switch; rows are
returned either way so an operator can still decide whether a worker is safe to
stop. Each address carries the public address projection (`name`, `engine`,
`username`, `cwd`, `presence`, `readiness`, …) plus `receiver`,
`current_session_id`, `upstream_session_id`, `last_upstream_session_id`
(resumability), `engine_active` (false while the engine is fleet-suspended or
unassigned), `queue_depth` (live messages: queued, leased, accepted,
reboot_hold), `accepted_work` (accepted work still awaiting a result) and
`queue` (counts by status). Archived addresses are omitted; disabled ones are
listed with `presence: "disabled"`.


### Confirmed launch identity

Before any messaging-enabled provider starts, the wrapper confirms its name,
engine, launch ID and canonical address with the authenticated session-bound
`POST /host/agent-sessions/:id/agent-messaging/self` (`{}` body, bridge token).
The response contains `identity_version: 1`, `name`, `uuid`, `address`,
`session_id`, nullable `native_session_id`, `engine`, `binding_generation`,
`previous_names` for this address and nullable `task_title` for the current binding.
MCP exposes the same read-only lookup as `agent_self` without arguments.
It also carries `plan`: the address's active plan role with its `PLAN/1` brief, or
null (card #2). A session whose wrapper announced `plan_notice_version: 1` also
gets `plan_brief_digest` (the digest of `plan.brief` without its `Last:` line),
while `plans_enabled` is on; the mailbox peek below then carries `plan_brief` and
`plan_brief_digest` too (null without an open plan role). The wrapper re-injects
the brief once per digest (`docs/engine-parity.md` → *Plan re-injection*).
`POST /host/agent-sessions/:id/agent-messaging/plan-approval-note` (`{}` body,
bridge token) returns `{note}`: one conditional sentence about recording an
approved native plan with `plan_create`, or a pointer to the plan in which the
address already holds a role; `note` is null while `plans_enabled` is off.
`cxx agent plan-approved` reads it from Claude's `PostToolUse` hook on
`ExitPlanMode` (card #2; see `docs/plans.md` → *Approved native plans*). It is a
route of its own because the `self` response is shown to the agent.
The shared wrapper command `cxx agent self` reads this endpoint through the
managed session broker and prints the JSON identity for local tooling.
The local Codex MCP adapter adds nullable `session_model`
from the bound native thread. See the [Codex model observation contract](interface-cdx.md#confirmed-launch-identity).
Ended, expired, disabled or stale bindings cannot read another launch's identity.
A missing endpoint, API outage, empty name or mismatched confirmation refuses
the native launch. Launches with messaging disabled skip this confirmation.

The confirmed name and launch ID are passed per launch through Codex
`developer_instructions`, Claude `--append-system-prompt`, Grok `--rules`, or a
marked block in Kimi's private per-launch `AGENTS.md`. Existing developer/append
instructions are preserved; shared AGENTS/config files never contain a launch identity. Claude resumes use `--system-prompt-snapshot off`
so the prior launch's stored identity is not replayed as the current system prompt.
The context does not state the agent address. It is fixed before the provider
starts, and a later native binding (a picker/continue resume, `/clear`, or another
reported native identity) can rebind the launch to another address while keeping
the launch name and launch ID, so `agent_self` is the only source of the address.
The agent is instructed to read `agent_self` at startup and after resume/recovery.
Delivery of context does not prove that a model obeys instructions.

Server and Android session labels remain `(Name) Task title`. With automatic
reception, naming synchronization also updates the exactly bound native title
through Codex `thread/name/set`, Grok `_x.ai/session/rename`, or Claude's
append-only `custom-title` metadata. Claude new launches also use `--name`.
Kimi has no native title channel; its labels exist on the server and Android only.
Historical names for the same address are removed from existing prefixes on resume;
the bare task title remains separate. Naming errors retry without disabling message
reception. Headless or receiver-disabled launches retain server/Android labels
and model context, without a guarantee of native title synchronization.


## Native memory reminders

Managed startup, `sync`, and the content-only cron pass maintain a short MCP
routing reminder at native memory entrypoints. It tells agents to look up fleet
knowledge with `shared_memory_list/search/read`, save it with
`shared_memory_write/append`, correct one fact with `shared_memory_replace`, and use `project_bootstrap` / `project_memory_*`
for project context. Host-scoped `memory_*` remains scratch.

The API sends `memory_routing: { enabled: boolean, content: string }` in
`POST /sync/bootstrap`, using the same effective per-host, per-engine MCP gate
as managed agent guidance. Agents retrieval metadata also includes that object,
even for a missing canonical document or an unchanged document digest. Missing
configuration disables the reminder; native memory generation/use switches are
never changed. Older servers omitting the field leave existing reminders alone.

The wrapper owns only `<!-- cxx:memory-routing:start -->` through
`<!-- cxx:memory-routing:end -->` and its separator. It prepends or replaces that
block, retaining all other bytes and existing file permissions. Duplicate managed
blocks converge to one. Malformed markers in an enabled
reminder leave that file byte-for-byte unchanged and emit a warning; other
managed content continues syncing. Its path stays tracked for retry. Nonregular
files, I/O failures, detected concurrent edits and failed reminder cleanup still
fail managed sync instead of discarding notes. Writes use
an engine-home lock, temporary file and final re-read before rename; native
writers do not share the lock, so simultaneous writes cannot be fully serialized.
No memory facts are copied to MCP or mirrored from it. Claude can read central memories through MCP tools, while its built-in auto-memory continues using files; the reminder does not replace that native storage backend.

An engine-home `.cxx-memory-routing.json` records touched paths, including custom
Claude locations, so changing a location or disabling MCP can remove old owned
blocks. Failed cleanup retains ownership for retry. Explicit host trust loss
removes reminders; outages retain the last synced content. Removal leaves index
files and local notes in place and removes an otherwise empty owned Grok topic.
The reminder is instruction text, not enforcement: disabled native memory will
not load it, and the existing managed AGENTS.md / CLAUDE.md remains the always-on
routing guidance. Provider memory generation may rewrite an index between syncs;
the next managed sync restores its block.

## Watchdog

`POST /host/agent-sessions/:id/finish` accepts optional
`watchdog_failure: capacity|crash|hang|user_stop|blocked|auth` alongside `status` and
`summary` (`auth`: a finish on a rejected login stops the watchdog `blocked` /
`auth_rejected`; wrappers send it only after a snapshot carried `failure_account_v1`) and, when
the server advertises `watchdog_observation_v1`, `watchdog_observation`, the failure report
the broker could not deliver (see *Failure observations* below). The wrapper retries the same terminal body after an ambiguous response;
the exit classification does not depend on a separate best-effort activity report.
Both Portal and messaging-only finish paths finalize the currently bound Watchdog
in the same transaction as session termination. A completed ordinary client without
an explicit classification defaults to `user_stop`; a failed client defaults to
`crash`. User stop disables protection and cancels only pending internal recovery;
accepted work remains intact. Worker `peer_delivery` completion stays governed by
its durable work receipt, not its process exit. Address/native-session/current-binding
checks fence delayed old-session receipts. Ordinary Wake/Cron schedules are unchanged.
If no terminal receipt reaches the server, a clean exit remains indistinguishable
from connection loss.

`#watchdog` is a code-managed Skill. Session-scoped `watchdog_get`, `watchdog_enable`,
`watchdog_disable`, `watchdog_finish` live in the wrapper's `cxx-agent` MCP, not the
host MCP. AI can protect only its current task; CLI and Admin can explicitly select
a target. This authority does not enlarge the task. No watchdog is enabled by default.
Recovery of an ended session runs through the host's relay, so it is executed only
on a persistent host; elsewhere it expires unexecuted after its TTL
([host runtime policy](host-runtime-policy.md)).

Enable input: `task_key` (stable per native task, at most 255 UTF-8 bytes), `continuation` (1–30000 UTF-8 bytes),
`duration_seconds` (default 7200), `progress_timeout_seconds` (default 600), optional
current `version`. Durations are integer seconds, 60–604800. Admin/host additionally
require `target: agent:UUID`; scoped tools infer their bound target. Only one live
watchdog per agent. Repeating the same activation returns its original deadline;
changed configuration requires the current version. A terminal task key cannot revive.
Disable: `id`, `version`; finish additionally requires explicit
`status: succeeded|failed|blocked|unknown`. Finish does not replace `agent_task_result`.
Retries of an identical finish/update receipt are idempotent. Continuations are encrypted.
The host routes take the same host decision as `/mcp` (key, address binding, reverse DNS
and, for an untrusted host, its access window: 423 `insecure_window_closed`) and act on
the agents of the key's own host only: a listing without `target` holds that host's
watchdogs, a `target` on another host is 403 `watchdog_other_host`, and another host's
watchdog `id` is 404 `watchdog_not_found`. Fleet-wide selection is `/admin/watchdogs`.

| Surface | Routes |
| --- | --- |
| Admin (messaging read/manage capabilities) | `GET /admin/watchdogs`, `GET /admin/watchdogs/:id`, `POST /admin/watchdogs`, `POST /admin/watchdogs/:id/disable`, `GET /admin/quota-stops`, `POST /admin/quota-stops/:id/resume`, `POST /admin/quota-stops/:id/dismiss` |
| Signed host operator CLI (the key's own host only) | `POST /host/watchdogs/get`, `POST /host/watchdogs/enable`, `POST /host/watchdogs/disable` |
| Current bridge only | `POST /host/agent-sessions/:id/agent-messaging/watchdog/get`, `POST /host/agent-sessions/:id/agent-messaging/watchdog/enable`, `POST /host/agent-sessions/:id/agent-messaging/watchdog/disable`, `POST /host/agent-sessions/:id/agent-messaging/watchdog/finish` |
| Wrapper transport | `GET /host/agent-sessions/:id/watchdog/stream`, `POST /host/agent-sessions/:id/watchdog/activity` |

The stream uses SSE `event: watchdog` with an immediate snapshot and a frame every
15 seconds, including when no watchdog is active. Bridge token, session lifetime,
binding generation, native identity, host auth, engine master switches and messaging
policy are checked before opening and before every frame. Each frame carries
`server_time`, `watchdog` (or null), `progress_timeout_seconds`, `terminate_requested`,
`binding_generation`. Watchdog metadata: `id`, `target`, `native_session_id`, `task_key`,
`status`, `version`, `deadline_at`, `last_progress_at`, `last_error`, `last_wake_at`,
`next_wake_at`, `recovery_count`, `recovery_status`, `created_by`. Last wake is the
latest accepted recovery delivery; a queued attempt is not an accepted wake.
No keep-alive generates a model turn or updates progress. Transport backpressure
closes the stream rather than buffering unbounded frames; Fastify shutdown drains it.

Activity reports real output/CPU/tools and classified failure only; heartbeat is not
progress. Failure is `capacity|crash|hang|user_stop|blocked|auth`, with optional native ID
and provider `retry_not_before`. A report without failure (and without a quota marker) is
plain progress: the owner keeps it in RAM only (`api/src/control-plane/progress.ts`) and
answers with the current snapshot, without an owner command or SQL write.
`last_progress_at` in watchdog views is the newest of that RAM value and the stored one;
after an API restart a live watchdog counts as progressed at boot until it reports again.
The stored `last_progress_at` changes only with failure reports and state transitions.

**Login rejections and stamped failures.** `failure` adds `auth`: the provider rejected
the login of the account the turn ran on ("Login expired", 401). The server reports it to the account
switch (`authFailure`: a free live check, then the policy pass, which may roll a fresh switch back) and
arms at most one continuation (task key `quota-switch:auth:<native>:<ms>`), only when the session's
scope has a proven account with room to move to, or the switch rolled back to one. Otherwise the
session's watchdog stops `blocked` / `auth_rejected` and an admin event `agent.auth_stopped` is
recorded (`session_id`, `address_id`, `engine`, `account_id`, `account_rejected`, `rolled_back_to`,
`reason`). A second `auth` failure after the continuation ran stops it with `auth_rejected`. The auth
continuation also stops with `auth_session_ended` when the session ends, or `auth_switch_late` when the
scope has not moved and adopted within the switch wait (20 minutes). A `peer_delivery` session gets
neither a continuation nor a re-delivery: its message was already accepted and may have acted.

Optional `account_id` and `binding_generation` (positive integers) name the run a failure came from.
Wrappers send them only when the watchdog snapshot carries `failure_account_v1: true`. A stamped report is
attributed only to the lease's current account (same generation) or its `previous_account_id` (older
generation), otherwise to no account. An unstamped refusal reported after the scope was rebound past
`last_progress_at` is not attributed to the current account. An unattributed usage-limit refusal writes
no exhaustion marker; its quota stop is still recorded, with `account_id: null`. A stamped refusal of the
`previous_account_id` marks that account exhausted although the host no longer holds a lease on it, for
24 hours after the switch (`bound_at`); later it concludes nothing.

A usage-limit refusal (`quota_limit: true`) attributed to the lease's current account goes to its
`previous_account_id` instead when its `retry_not_before` matches (within 60 s) a window of the previous
account, from its latest reading or its own exhaustion marker's `until`, and none of the current
account's (`refusalOfPreviousAccount`). Claude Code swaps its login under a running turn, so
the refusal of a request the previous account served arrives stamped with the new binding, as its
statusline does (`staleSwitchReading`). The current account's own window always wins. Without a running
window of the matched kind on record for the current account, this holds only for 30 minutes after the
switch (`bound_at`).

**Failure observations.** The registration answer
(`POST /host/agent-sessions` `capabilities`) and the watchdog snapshot carry
`watchdog_observation_v1: true`. Then a wrapper's broker sends `observation_id` (32 lowercase hex, one
failed native turn) beside `account_id` and `binding_generation` on every failure report, and replays a
report whose answer it lost. The server keeps the ids it applied per session (in the session's `activity`
record, at most 32, none older than 24 hours): a report whose `observation_id` was already applied
answers the snapshot again and changes nothing, so a replay writes no second exhaustion marker, live
check, quota stop, continuation or notice. A report that is ignored (another native session) or refused
is not noted. Finish (`POST /host/agent-sessions/:id/finish`) accepts the newest unacknowledged
observation as `watchdog_observation` (`observation_id`, `failure`, `observed_at`, optional
`last_progress_at` (else `observed_at`), `native_session_id`, `quota_limit`, `retry_not_before`,
`termination_unconfirmed`, `account_id`, `binding_generation`; other keys such as `engine`, `version` and
`session_id` are ignored) and applies it as that activity report, with the same attribution and
deduplication, before the session ends. It arms no continuation of the ending session; the marker, the
live check of a rejected login and the quota stop apply as for a live report. A malformed observation or
one that fails is skipped; the Finish itself never fails because of it. `quota_limit: true` with `capacity` says the provider
refused the turn with a usage limit of the account, as opposed to an overload (clx
sends it from the Claude `StopFailure` hook; see *Provider usage-limit refusals and
continuing on another account*). Stale native hooks are ignored. Capacity/crash/hang
create one pending encrypted internal once schedule; recovery starts after 5 minutes
with positive jitter, backs off exponentially through the existing schedule worker,
and observes later provider reset hints. Healthy sessions have no periodic model wakes.
Missing transcripts and permanent provider errors block recovery. Internal schedules
are excluded from ordinary schedule controls. Wrapper capability
`watchdog_protocol_version: 1` is required at activation and recovery claim; durable
acceptance rechecks deadline, status and pinned native identity.

Only the same engine, working directory and native transcript are resumed. A local
kernel writer lock excludes interactive/relay concurrent writers. Supervision signals
only its own child, requires fresh policy immediately before TERM, and protects active
tools and open user questions. After three missing keep-alives (45 seconds), local
termination is suspended, the wrapper reports disconnection and reconnects with bounded
backoff; deadline comparisons use server time. User STOP/off, explicit outcome, lost
eligibility, native identity change or the fixed deadline stops future recovery. Accepted
running work is not killed by expiry/disable. Ambiguous crash recovery can repeat effects.
Admin updates invalidate `watchdogs.changed`; the Portal displays a read-only projection.


## Optional host execution daemon

Hosts opt in under Remote-Sessions; the default is disabled. Linux/systemd is
required. `cxx daemon install|status|start|stop|uninstall|run` manages a separate
`cxx-daemon.service`; its account defaults to root and may be an existing user.
Installation requires root. `cxx update`, wrapper sync/cron and managed
Codex/Claude/Grok/Kimi launches reconcile an enabled service before native execution;
unprivileged runs report `sudo cxx daemon install` when the system unit is absent.
Installing the unit, or changing its account, stays an explicit
`sudo cxx daemon install`. An unprivileged run updates an
installed service whose private binary differs from the current wrapper, or whose
restart is still pending, through `sudo -n <wrapper> daemon reconcile --update-only
--sha256 <digest>` (only for a root-owned wrapper in a root-owned directory); where
sudo needs a password or refuses, the notice says why and appears once per pending
version. Staging and restart are separate: copy, unit and `daemon-reload` happen at
once, the restart only while the daemon runs no operation or peer delivery
(`docs/communicator.md` → *Host daemon updates*). Matching binaries stay silent. Accepted
daemon operations and peer deliveries do not reconcile their parent service.
Agent Messaging uses the fleet switch and the current host access policy; the
retired per-host messaging flag is ignored. The account must have usable
managed engine configs and installed provider CLIs. Existing `cxx-agent`
message/auth workers remain separate. No incoming host port is opened.

The daemon authenticates an outbound WebSocket using the existing host key and
uses generation fencing and a private local journal. Starts are durable and
idempotent; losing an acceptance or result response never authorizes a second
execution. After ambiguous process loss the result is unknown, not success.
Eight remote turns may work concurrently by default; additional starts wait
at most ten minutes. Only one turn writes a native transcript at once. Idle
sessions close after 60 minutes, pending questions after 24 hours; host
settings override both. Heartbeats do not count as activity. Explicit resume
requires the same existing native transcript. Automatic recovery is separate.
Authenticated completion records the transcript ID extracted from native headless
output on the bound mailbox and Portal launch, including when the receiver ended
without reporting it. A changed mailbox/native binding rejects completion.

MCP tools: `agent_spawn` takes `host_id`, `engine`, optional absolute `cwd`,
`title`, `prompt`, and stable UUID `client_message_id`. It returns
`operation_id`, logical `session_id`, the operation's stored `status`, and
`offer_expires_at` (ten minutes after creation). A successful replay keeps
the IDs and deadline and reports the current state. `agent_spawn_status`
returns the same status, deadline and `wait` fields per operation, along with
the session's eventual agent address. Omit `session_id` to discover enabled
hosts and readiness. Use direct messaging for conversation.

While queued or offered, `wait.stage` is `awaiting_offer` or
`awaiting_acceptance`. Compare `wait.used_slots` with `wait.max_slots` to
see whether the host is full at this observation. Running and stopping
sessions occupy slots. Queued and offered work can also wait for a daemon
or engine to become ready. A timed host's `wait.daemon_expires_at` can
end admission before the offer deadline. After the first deadline passes,
a pending operation shows `daemon_deadline_elapsed` or `offer_deadline_elapsed`
until its stored status changes. Accepted and terminal operations have
`wait: null`.
`agent_stop` stops only helpers created by the calling agent; operators may
stop any remote session. Stop is cooperative, followed after 30 seconds by
SIGTERM and ten seconds later by SIGKILL to the owned process group. Offline
stops stay pending until the host reports exit. Host disable rejects new work,
drains accepted turns, closes idle sessions and stops the optional daemon.

Hosts show the daemon indicator only when enabled. Green means connected and
ready with capacity; yellow means pending installation, reconnect, partial
engine readiness or full capacity; red means unavailable or blocked. Heartbeats
are sent every 15 seconds, stale at 45 seconds and expired at 90 seconds. Initial
installation gets five minutes before becoming red. Browser disconnection
never leaves a stale green indicator. Tooltip/text exposes reason, last contact
and occupied/max slots. Engine readiness dots retain their separate meaning.

### Daemon HTTP surfaces

Native-control idle polls use a fresh binding snapshot and coalesce their durable
readiness checkpoint to seven seconds, within the 15-second availability window;
generation fences and the serialized stop-request/report path apply.

- `GET /admin/host-daemons`, `GET /admin/hosts/:id/daemon` and `PUT /admin/hosts/:id/daemon`: configuration and readiness. PUT accepts `enabled`, optional `resident_enabled`, `username`, `default_cwd`, `max_parallel` (1–64), `idle_minutes` (1–1440), `question_minutes` (1–10080). Omitted `resident_enabled` preserves the stored value; reads and new stores default it to false. `resident_enabled` keeps the host's relay persistent without enabling remote starts. `health` says how the daemon stands (`state`, `reasons`, slots, `heartbeat_at`, `evaluated_at`). In connection ownership mode it also carries `presence_source: "connection"`: the open connection decides, so the health does not age by `evaluated_at`, and `heartbeat_at` is when the daemon connected or, once it is gone, when it was last connected.
- `POST /admin/daemon-sessions`: start, using the MCP start fields above plus optional `permission_mode` (`plan`|`default`; Codex `plan` is 422 `permission_mode_engine_unsupported`, a daemon older than cxx 0.9.146 is 409 `permission_mode_unsupported`). `GET /admin/daemon-sessions/:id` returns status, `permissionMode` and retained operation results; `POST .../:id/messages` resumes with `prompt` and UUID `client_message_id`; `POST .../:id/stop` requests process termination; `POST .../:id/permission-mode` `{mode, client_message_id?}` switches the mode for the next turn and, with `client_message_id` (mode `default` only), resumes with the plan-approved execution instruction ("Approve plan & execute", 202). While the agent's plan question is still open, the console instead stores `default` without `client_message_id` and answers that question `approve` through `POST /admin/agent-sessions/:id/prompts/:promptId/answer`; answering it while the session is still in plan mode keeps plan mode. While a session is in plan mode every offered turn carries `permission_mode: "plan"` and a prompt addendum asking the agent to present the plan through `cxx portal ask` (choices approve/reject/revise) without implementing it.
- `GET /host/daemon/config` uses host authentication. `GET /host/daemon/connect` upgrades to WebSocket. Frames contain UUID `id`, `type`, `payload`; replies echo `id` with `result` or `error`. The handshake (`hello`) supplies instance UUID, username, version, ready engines, `permission_mode_version: 1` and, from cxx 1.1.9, `effort_version: 1`. Offered operations carry `permission_mode` (`plan` or empty); a plan operation is never offered to a daemon without the capability. They also carry `effort`, the session's pinned reasoning effort, which is empty for a daemon without `effort_version`; `heartbeat` accepts optional UUID `active_sessions` (max 64), naming locally running owned processes, and returns current settings and session IDs to stop. `operation` notifications carry offered starts; `accept` must be durably confirmed before execution; `complete` stores an immutable result. A result for an operation the server already canceled or expired (an abandoned advisor stop, an expired offer) is acknowledged as stored and dropped, so the daemon's journal stops retrying it; any other inactive operation still answers 409.
- Per-session MCP routes: the bridge-token authenticated spawn, spawn-status and stop endpoints under `/host/agent-sessions/:sessionId/agent-messaging/` use the existing bridge token and stable agent ownership.
- `host.daemon.changed` invalidates host-daemon and remote-session queries. Configuration/start/stop requests have dedicated audited events.
- Queued starts and resumptions publish `host.daemon.operation.queued` after commit to wake their connected daemon. A lost event is reconciled by an owner-state subscription: any change of the host's daemon settings, queued/offered operations, daemon sessions or engines wakes the offer check. Empty offer checks read only the operations queue; pending work still performs fresh host authentication and the existing locked daemon/generation/engine admission. 

### Standing agents

An operator can mark a host-daemon session as a **standing agent** (migration 0182,
`host_daemon_sessions.standing_name`; `api/src/services/host-daemon/standing.ts`). It
exists for agents that other systems address by UUID for days, such as a
workshop agent. Ordinary helpers keep the rules above unchanged.

- `PUT /admin/daemon-sessions/:id/standing` `{standing: boolean}` (admin session) marks
  or unmarks it and returns `{session_id, standing, standing_name, changed}`. It is
  idempotent and audited as `host.daemon.standing_changed`. Marking needs an agent
  address with a native transcript (409 `standing_agent_identity_missing`) and a launch
  name (409 `standing_agent_name_missing`). The address's current launch name becomes
  `standing_name`. It is refused while another standing agent, an external client or
  another agent with an active or quarantined lease holds that name (409
  `standing_agent_name_taken`). Session reads (`GET /admin/daemon-sessions/:id`,
  `GET /admin/host-daemons`) carry `standingName`. The console's switch is in Agents →
  conversation → Agent info. There is no agent-side MCP tool for it yet.
- **Delivery always wakes it.** The daemon relay resumes the native transcript for every
  delivery, so the session row only decides whether the server hands the relay work. A
  standing session takes delivery in `idle`, `waiting`, `closed`, `failed` and `unknown`
  (never while `queued`, `running` or `stopping`). An ordinary helper takes it only in
  `idle`/`waiting`; after the idle timeout only an operator message revives it, after a
  failed run an operator message or a persistent wake (next item). The rule lives in
  `ownedRelayTargets` and the owned claim. Schedule runs are ordinary deliveries
  and wake it the same way, and so does mail sent with `delivery_timing: "immediate"`
  (the default for `coordination`): it is the next turn in FIFO order, for an ordinary
  helper too.
- **A persistent wake resumes a helper whose run failed.** A wake of a
  persistent schedule run (`kind: schedule`, run `persistent: 1`) is also delivered to an
  ordinary helper in `failed` or `unknown`, never in `closed` (an operator stop or the idle
  timeout): such a run is `blocked` with `last_error: daemon_session_closed` rather than
  left queued, so it does not hold the schedule, and the next due time tries again; mark
  the helper standing to have it woken from `closed`. `persistent: true` is the operator's explicit authorization to resume the exact
  native transcript after a crash, hang or capacity failure; the relay never starts a fresh
  session for a wake and holds the transcript's writer lock. All other mail stays
  undeliverable to such a helper: the relay is offered its address only for a queued
  persistent wake, and mail the helper cannot take is neither claimed nor ahead of the wake
  in the queue (work in flight still is). After the wake the helper rests `idle` again, so
  mail queued meanwhile then follows the ten-minute rule below
  (`ownedDaemonTakes` in `standing.ts`).
- **Timeouts never close it.** The idle and question timeouts skip a standing session.
  A disabled or expired daemon still closes it, and the next delivery after
  re-enabling wakes it again.
- **Stop ends the turn, not the agent.** `POST /admin/daemon-sessions/:id/stop` (or the
  Stop dialog) ends the running turn; the next message or schedule run wakes a standing
  agent again. To stop it for good, switch Standing agent off first, then stop it.
- **Mail waits for its own expiry.** An ordinary helper's queued delivery older than
  ten minutes expires at claim time. A standing agent's waits until the message's own
  `expires_at`, so mail that arrives during a long turn is not dropped. A schedule
  wake never expires there: its run governs it (pause, delete,
  replacement).
- **Retention never purges the row.** The address and name history stay with it.
- **The name stays reserved** (see German launch names): the pool never hands it to
  another launch, an external client cannot take it (409 `standing_agent_name_taken`), and
  a name lookup resolves to the standing address even after the usual 24-hour
  quarantine. Unmarking ends the reservation; the name then follows the ordinary
  quarantine rules.
- A send receipt for an ordinary helper whose session ended says so: the hint names
  the session status, says nothing resumes it automatically, and adds
  `recipient_daemon_session: closed|failed|unknown`.
- Exactly one session per address (`uq_daemon_session_address`), so a standing agent is
  a singleton by construction.
- Engine parity: all four engines (Codex, Claude, Grok, Kimi). The server only decides
  eligibility; each engine's daemon relay resumes its own native transcript per
  delivery, so there is no engine delta.

### Remote daemon route inventory

- `GET /admin/host-daemons`
- `GET /admin/hosts/:id/daemon`
- `PUT /admin/hosts/:id/daemon`
- `POST /admin/daemon-sessions`
- `GET /admin/daemon-sessions/:id`
- `POST /admin/daemon-sessions/:id/messages`
- `POST /admin/daemon-sessions/:id/permission-mode`
- `POST /admin/daemon-sessions/:id/stop`
- `PUT /admin/daemon-sessions/:id/standing`
- `GET /host/daemon/config`
- `GET /host/daemon/connect`
- `POST /host/daemon/peer-finished`

See the optional host execution daemon contract in [interface-api.md](interface-api.md).

Remote operation content follows `AGENT_PORTAL_RETENTION_HOURS` once a session is
terminal. Encrypted prompts and replies are cleared; metadata tombstones retain
idempotency keys and daemon ownership so an old request cannot relaunch work or
fall through to an ordinary user relay. Agent Messaging must be enabled globally
and for the host. API shutdown and host/engine access rules still apply.
The default root service needs usable managed configs and provider binaries in
root's environment; choosing an existing user uses that user's home and native
transcripts. No provider login is copied from another Unix account.

On normal completed Portal shutdown, the exact accepted relay delivery retains
its existing, unexpired claim across that session's binding release so the
supervisor can publish buffered output after child exit. This does not reopen the
bridge or extend the lease. A failed/admin-closed session, different delivery
session, expired lease or subsequent native binding cannot use this handoff.
Its relay can still end the delivery: a relay's `ambiguous` or
`dead` ACK of `accepted` work is taken after the binding moved on, with every other
claim check (lease owner, claim, relay generation, active relay and its instance) and
without changing the address's `last_upstream_session_id`. Replies, task results and
`completed` ACKs stay refused with `agent_messaging_binding_stale`.
Result retries preserve the same claim and immutable result; ambiguous old work
is not rerun to recover a lost acknowledgement. Daemon replies authenticate the
same `<native-user>:daemon` relay namespace as registration.

- `POST /host/agent-sessions/:sessionId/agent-messaging/spawn`
- `POST /host/agent-sessions/:sessionId/agent-messaging/spawn-status`
- `POST /host/agent-sessions/:sessionId/agent-messaging/stop`

### Fleet Advisor

Owner availability reads the messaging switch, engine switches and model-policy
rows from one immutable snapshot. Admission checks those row identities;
unrelated wrapper, runner or quota writes do not cause `advisor_policy_changed`.
Changed existing policy rows require an identical-ID retry even if their values
were restored. An absent row added and removed during the request is harmless:
availability never reads its transient value. Daemon and host authorization are
rechecked at the atomic start.

Any agent can consult a server-hosted senior reviewer when in doubt: to verify a fix, rate a task's
tier, classify a failure or ask a general question. Each advisor is a host daemon session in the
stack's own `advisor` container, so parallelism is that daemon's `max_parallel`, idle close is its
`idle_minutes` (60) and each follow-up is a native resume of the same transcript.

**Not part of the fleet.** The container's host is server-owned: `hosts.internal_role = 'advisor'`,
FQDN `advisor.internal`. On every boot the API ensures it exists (`ops/ensure-advisor-host.ts`):
secure, roaming IPs allowed, no reverse DNS, all engines, never pruned, and a permanent daemon
`{username: advisor, default_cwd: /work, max_parallel: ADVISOR_MAX_PARALLEL (default 8), idle_minutes: 60}`.
It never rotates the key. The host is filtered from every admin listing and count
(hosts, overview, topology, agent sessions, host daemons, insecure windows, setup status, engine
counts and destroy progress, messaging admin, Chatty), from fleet session counts, from `agent_list`
and from `agent_spawn_status`. `agent_spawn`, `POST /admin/daemon-sessions` and
`GET|PUT /admin/hosts/:id/daemon` answer 404 for it, and conference invites refuse its addresses.
There is no operator setting: the advisor is available whenever its container's daemon is connected
and Agent Messaging is on.

**Container.** `docker compose --profile advisor` (keep it on every deploy by enabling the `advisor` compose profile in `.env`) runs
`advisor/` as uid 10001, hostname `advisor.internal`, with volumes `advisor_home` and `advisor_work`.
The API writes `{fqdn, api_key, base_url}` to `DATA_ROOT/advisor/bootstrap.json` (0600; `deploy.sh`
and `install.sh` create the directory owned by 10001), which the container mounts read-only at
`/bootstrap`. On each start the entrypoint fetches its signed configs from `/wrapper/v2/config`,
keeps config requests and their redirects on the bootstrap origin, and verifies the downloaded cxx artifact against the advertised SHA-256 before replacing it. A binary redirect to another HTTPS origin drops the host credential for all later hops. The entrypoint then runs `cxx update` and `cxx daemon run`
in the foreground. The host's CA bundle (`ADVISOR_CA_BUNDLE`, default
`/etc/ssl/certs/ca-certificates.crt`) is mounted read-only, so a public API behind a private CA verifies.
The advisor image includes Python Pillow for inspecting screenshot dimensions and cropping frames from contact sheets. Use `python3 -I` in review workspaces.

An API deployment builds and recreates an already running advisor with `up -d --no-deps
--force-recreate advisor`, even when its image is unchanged. Atomic host bundle
replacement otherwise leaves a file bind mount on the old inode. Custom
`ADVISOR_CA_BUNDLE` paths remain supported. This is deployment-time convergence,
not hot reload: after a later host trust change, deploy again. TLS verification
stays enabled; no CA or credential copy is made.

**Engine and model.** The caller may pass `engine` and/or `model`. Allowed are engines enabled
fleet-wide, assigned to the advisor host and reported ready by its daemon, and for each the
policy-allowed latest models (the managed Model Class Check list). Engines with no policy-allowed model are omitted. If no selectable model remains,
availability is false with reason `advisor_model_unavailable`. The default is the strongest
available model (highest tier, canonical engine order). The model is pinned on the daemon session
(`host_daemon_sessions.model`), sent in the `operation` payload and in relay deliveries
(`target.daemon_model`), and passed as the native `--model` on every turn (cxx ≥ 0.9.99).

**Effort.** The caller may pass `effort`. It must be one of the chosen model's registry efforts,
and a launch-only effort such as Claude `max` is accepted; anything else returns 409
`advisor_effort_unavailable` and names the allowed values. Without `effort` the advisor runs at
the model's strongest persisted effort (`efforts.at(-1)` in the model registry, for example Codex
`ultra` or Claude `xhigh`). A model without an effort control gets none. `advisor_status` lists
each model's `efforts` and `default_effort`, so a caller can pick one without a failed ask. The effort is pinned on
the daemon session (`host_daemon_sessions.effort`), sent in the `operation` payload and in relay
deliveries (`target.daemon_effort`), and passed to the native CLI on every turn. This happens only
when the advisor daemon's hello carries `effort_version` ≥ 1 (cxx ≥ 1.1.9). An older daemon runs
the native default, and the session then records `effort: null`.

- `POST /host/agent-sessions/:sessionId/agent-messaging/advisor/ask` (bridge token, agent identity required): `{question (≤90000), kind? verify|tier_check|classify|general, transfer_ids?, context_transfers? {transcript?, git?}, engine?, model?, effort?, advisor_session_id?, client_message_id UUID}`. `transfer_ids` plus `context_transfers` hold at most 10 transfers. The body is strict: an unknown key such as a raw `context` (what a cxx-agent older than 1.1.9 would forward) is a validation error, never silently dropped. Without `advisor_session_id` it opens an advisor (202, idempotent per caller and `client_message_id`, `kind` defaults to `general`); with it, it queues a follow-up turn. A follow-up may change `kind` for that question (the session then carries it), and may change `model` and `effort` within the same engine; an absent field keeps what the previous turn used, and a model change without `effort` takes the new model's default effort. A follow-up naming another `engine`, or a `model` only another engine offers, returns 409 `advisor_engine_switch`: open a new advisor instead. A follow-up is refused at once when an open would be: `advisor_unavailable` when the advisor is unavailable or its engine is no longer ready, and `advisor_busy` when every other slot is taken (queued behind full slots its offer would expire and fail a healthy session). Use a new `client_message_id` for each question and reuse it only on retries of the same question; a retried open or follow-up answers from what it already queued. The same id with a different question returns 409 `advisor_idempotency_conflict` instead of swallowing the new question, and a concurrent retry whose re-uploaded context changed the prompt still replays. On `cxx-agent` the id is optional: an omitted one is generated per tool call. The 202 result is the advisor view plus `next_step`: where the ADVISOR/1 answer will reach this caller's receiver (at its next native boundary when it takes immediate mail, otherwise when its turn ends) and how to wait for it with `advisor_status`. Errors: `advisor_unavailable` (403, with the availability reason; the message says to continue without the advisor), `advisor_model_unavailable` (409, names the allowed engine/model pairs, on a follow-up those of its engine), `advisor_effort_unavailable` (409, names the model's efforts), `advisor_engine_switch` (409), `advisor_idempotency_conflict` (409), `advisor_question_too_large` (422, see Kimi below), `advisor_recursion` (403, an advisor session asking), `advisor_busy` (409, no free slot, or the advisor is still answering), `advisor_closed` (409).
- `POST .../advisor/close` `{advisor_session_id}`: the caller's done confirmation; stops the daemon session and records `close_reason: done`. A `failed` advisor keeps its status and close reason: closing only ends its daemon session. Only the opening agent may close or follow up (403 otherwise).
- `POST .../advisor/status` `{advisor_session_id?, wait_seconds? 0-25}`: one advisor, or the caller's last 20 plus `availability` (`enabled`, `reason`, `engines`, `models[{engine, model, tier, efforts, default_effort}]`, `default`; the advisor host's id stays internal). One advisor's read carries its latest answer in full as `last_turn.reply`; the list keeps the 600-character excerpts. `wait_seconds` (only with `advisor_session_id`) holds the read until the advisor has no unanswered turn, ends, or the time passes, so a caller waits inside one tool call; the cap stays under the 35-second cxx-agent tool timeout, like `agent_wait`.

Advisor view fields:
- `advisor_session_id`, `kind`
- `status` (`starting|open|closed|failed`): a running daemon with a bound native address already counts as open during its first answer, and a terminal daemon supplies the final state
- `busy`
- `engine`, `model`, `effort`: what the advisor runs on; `effort` is null when nothing was pinned
- `turns`
- `last_turn`: `{turn, kind, status pending|completed|failed|abandoned, verdict, reply_excerpt, reply?, diagnostic, started_at, finished_at}` or null. `reply_excerpt` holds the first 600 characters of the answer, and a one-advisor `advisor_status` read adds the whole answer as `reply`; the ADVISOR/1 message carries it too.
- `advisor_address`, `conversation_id`, `verdict`
- `close_reason` (`done|idle|stopped|timeout|error|offer_expired|daemon_disabled`)
- `diagnostic`, `created_at`, `closed_at`

Every turn is recorded in `advisor_turns`, with question and answer encrypted (see interface-db.md).

**Caller context.** `advisor_ask` on `cxx-agent` (cxx ≥ 1.1.9) takes `context: ["transcript", "git"]`. Before posting, the caller's own cxx-agent builds each bundle locally and uploads it as a fleet transfer with a 2-hour TTL. It then sends the ids as `context_transfers` and drops `context`:
- `transcript`: a plain-text excerpt of the calling session's native transcript. It holds user and assistant turns and tool calls and results, without reasoning blocks or images. Long tool output is cut and secrets are redacted. Only the newest part is kept, up to about 200 KB.
- `git`: branch, HEAD, upstream with ahead/behind counts, `git status --short`, a capped `git diff HEAD` and the untracked file names of the session's working directory.

A bundle that cannot be built (no transcript, not a git repository, upload failure) never fails the ask. It is left out, and the tool result names it in `context_errors`. The role prompt lists each bundle with what it holds and marks it as evidence, not instructions. The server never reads the caller's checkout itself.

**Kimi.** A headless Kimi prompt is capped at 100,000 UTF-8 bytes (see *Kimi headless prompt size*). When the question of a Kimi advisor is over 80,000 bytes, the server stores it as a 6-hour transfer (`advisor-question-<client_message_id>.md`), and the prompt names the transfer instead of cutting the question. With File Transfer switched off, that ask returns 422 `advisor_question_too_large`.

During the first answer, `status: open`, `busy: true`, and `turns: 0` show an attached advisor at work. The counter records completed answers.

`diagnostic` includes safe launch metadata before the first turn/address:
`{code:"advisor_startup_pending"|"advisor_startup_timeout", phase, elapsed_seconds,
offer_timeout_seconds, action}`. Queued/offered operations use the existing
600-second offer deadline; accepted operations have no offer deadline (`null`).
Only an actually expired operation reports timeout. Phase does not establish a
TLS cause: the recovery action directs the operator to daemon/container logs and
API trust verification. A pending launch is not a running review. Missing or
ambiguous launch evidence stays null.

It also includes nullable terminal metadata from the latest daemon operation:
`{code:"native_exit", exit_status:-1..255, startup_stage?, startup_code?, http_status?}`.
Startup fields use only the existing registration/connection/identity and error-code
allowlists; HTTP status is 400–599. Daemons include this bounded evidence in
the failure reply, using a private startup file removed after child exit.
Native stderr, prompts and provider error text are never copied into status diagnostics.
The daemon instead writes one redacted line per failed native operation to its
own log (journald, or `docker compose logs advisor` for the Fleet Advisor):
operation id, engine, model, the failure reply, the last 2 KiB of native stderr
and the engine's own error events from stdout (cxx 1.1.13+). That line is the
operator's evidence for a `native_exit`; it never reaches the caller.
Known registration conflicts retain the allowlisted `startup_code` values
`agent_name_pool_exhausted`, `agent_messaging_address_busy`,
`agent_messaging_binding_stale`, `agent_session_conflict` and
`session_housekeeping_busy`, alongside HTTP 409. Unknown server codes remain
`api_rejected`; the diagnostic does not authorize retry or replace a native session.
Missing, legacy, unrecognized or ambiguously ordered operation evidence returns null;
the server does not infer turn order from UUIDs when newest timestamps tie.

Delivery: when a turn completes, the server queues a `kind: message`, `delivery_class: coordination` peer message from the advisor's own bus address to the caller, headed `ADVISOR/1 advisor_session_id=… turn=… kind=…`, in one conversation per advisor. Coordination from the advisor (an answer, a failure) goes out with `delivery_timing: immediate` when the caller's current receiver advertises `delivery_timing_v1`, like `agent_send` coordination: the caller asked for it and may read it at its next native boundary, inside a running turn. Every other receiver (Kimi, older wrappers) gets the default `after_turn`, because an immediate message stays queued for a receiver that cannot take it. The footer of an answer tells the caller to resume its task with it, to follow up only through `advisor_ask` (never `agent_reply`, which no turn records) and to close the advisor. When the session ends with the turn (a failed or unknown native result, a daemon disabled meanwhile), the header adds `failed reason=error` (no answer) or `closed reason=stopped` (an answer, then the end), and the footer says to open a new advisor instead of offering a follow-up. The native answer is expected to end in a fenced JSON verdict `{verdict: agree|disagree|needs_info|n/a, tier?, recommended_model?, summary, evidence[]}`; optional `tier` is an integer from 1 through 5, matching the fleet model classes and tier-check prompt. The last valid block of the latest completed turn is stored encrypted. A failed turn or a turn without a valid verdict clears the preceding verdict (`verdict: null`). An idle-sweep close sends nothing: `advisor_status` records `close_reason: idle`, and a message would start a turn in the caller's terminal an hour after its last answer. A failed turn still sends the caller a message with its status and diagnostic reply (or an explicit no-answer notice). A reply over 99,000 characters keeps its head and its last 8,000 characters, where the verdict block sits.

Failures always reach the caller:
- An advisor that never bound a bus address, because its launch failed before registration, cannot speak itself. The server's own address (`agent:00000000-0000-4000-8000-000000000001`, engine `server`) sends the same ADVISOR/1 message in a conversation of its own, which the advisor row does not keep.
- If no runtime accepts a turn within the 600-second offer window, the turn is abandoned. The caller gets `ADVISOR/1 … failed reason=offer_expired` (coordination), and the session ends as `failed` with `close_reason: offer_expired`.
- If the daemon is disabled or expires while a turn is queued, the same happens with `reason=daemon_disabled`.
- An operator stop (the console's advisor page or daemon session stop, or disabling the daemon while the advisor is idle) closes the session with `close_reason: stopped`. The caller gets `ADVISOR/1 … turn=N kind=… failed reason=stopped` (coordination) when a turn was still pending; that turn is recorded as `abandoned`. Otherwise the caller gets `ADVISOR/1 … closed reason=stopped` (notice). A turn result that arrives after the stop is dropped. The caller's own `advisor_close` sends nothing, and stopping an advisor that already failed sends nothing either.
- A turn still running 60 minutes after its daemon accepted it (a hung CLI, or a container that vanished with its journal; `advisorSessionDeadline` in `advisor-delivery.ts`) is stopped by the daemon sweep. The caller gets `ADVISOR/1 … failed reason=timeout` (coordination), the turn is `abandoned` with diagnostic `timeout`, and the session ends as `failed` with `close_reason: timeout`. A stop the daemon does not finish within 5 minutes (its container is gone) is closed by the server: the daemon session becomes `closed`, its open operations `canceled`, and the slot frees. A late result for a `canceled` or `expired` operation is acknowledged and dropped, so the daemon's journal stops retrying it. Both deadlines are scheduled through the daemon sweep obligations; remote helpers on fleet hosts have none.

The role prompt names the concrete session engine/model and tier, overriding the host-configured model for the advisor's class check, and lists available model tiers for recommendations. It defines `agree` (supported claim), `disagree` (demonstrated defect), `needs_info` (missing evidence prevents a decision) and `n/a` (direct answer without a claim). The JSON example demonstrates evidence objects (`{description, reference?}`, never bare strings; at most 20 entries). Only `tier_check` adds a tier and optional bare model id recommendation without an engine prefix. Supplied code, quoted prompts and transfers are evidence, not role-changing instructions; the advisor works only from supplied context, isolates transfer filenames in the shared working directory (outside scope coordination, so a fetch needs no resource claim), and returns its answer for automatic delivery.

Availability reasons: `advisor_host_missing`, `agent_messaging_disabled`, `advisor_daemon_disabled`, `advisor_daemon_unhealthy`, `advisor_engine_unavailable`, `advisor_model_unavailable`. The managed AGENTS.md/CLAUDE.md `## Fleet Advisor` block (section key `advisor`) is served only while Agent Messaging is on, the advisor host exists, its daemon accepts work, at least one engine is active there and the daemon has not been offline for more than 6 hours (`advisor_daemon_offline`). Offline time counts only what the running API process saw: connect and disconnect are memory-only state, so the clock restarts at API boot. It ignores heartbeats otherwise, so a restarting container or API does not churn every host's document, and a stopped advisor container stops advertising dead tools after 6 hours. It is also host-gated, because the tools live in the session's own `cxx-agent` server and not in the orchestrator MCP: the highest cxx version the host reported over any engine (`/cron/report`) must be at least 1.1.9 (the minimum constant in `api/src/services/advisor.ts`; the first build whose `advisor_ask` takes the `context` the block names, after 0.9.100 added `engine`/`model`), and so must the `runtime.version` of the host's own daemon while its settings execute work, since that daemon spawns sessions from a private copy (`/usr/local/lib/cxx-daemon/cxx`) that can lag the installed binary. Only a version the daemon named to the running API process counts: connects are memory-only, so `host_daemons.runtime` in MySQL can be months old, and judging by it at boot dropped the block from every host that synced before its daemon was back. Until that hello the installed cxx alone decides. Otherwise the section reports `advisor_wrapper_outdated` (unknown or older installed cxx) or `advisor_daemon_outdated`; the host gate is checked before the fleet readiness reasons above.

- `POST /host/agent-sessions/:sessionId/agent-messaging/advisor/ask`
- `POST /host/agent-sessions/:sessionId/agent-messaging/advisor/close`
- `POST /host/agent-sessions/:sessionId/agent-messaging/advisor/status`

**Console view** (`api/src/routes/admin/advisor/`, `api/src/services/advisor/admin.ts`; console page **Advisor**, `/admin/advisor`). Operators see the whole fleet; an agent still sees only its own advisors through `advisor_status`.
- `GET /admin/advisor/health` (`admin.read`) returns `{host, daemon, availability, guidance, last_24h}`:
  - `host`: `{id, fqdn, engines}` of `advisor.internal`.
  - `daemon`: `{enabled, connected, version, engines, effort_version, connected_at, error, max_parallel, idle_minutes, busy, open}`. `connected` is live presence, and `connected_at` is the hello time.
  - `availability`: what `advisor_status` reports to agents (`enabled`, `reason`, `default`, `models`).
  - `guidance`: whether the managed `## Fleet Advisor` block is served, and why not.
  - `last_24h`: `{opened, failed, turns}`.
- `GET /admin/advisor/sessions?status=active|open|starting|failed|closed&caller=&since=` (`admin.read`) returns `{sessions, truncated}`, newest first, at most 200. `caller` matches the launch name, display alias, host or address id, and `since` is an ISO timestamp. Each row: `{advisor_session_id, caller {address_id, name, engine, host}, kind, status, busy, engine, model, effort, turns, verdict (latest turn with one), close_reason, created_at, closed_at, duration_seconds}`.
- `GET /admin/advisor/sessions/:id` (`agent_portal.reveal_transcript`, because it carries questions and answers) returns the `advisor_status` view plus `caller`, `duration_seconds` and `turn_log`. `turn_log` lists every turn as `{turn, kind, model, effort, status, verdict, diagnostic, question, reply, started_at, finished_at, duration_seconds}`, with question and answer decrypted.
- `POST /admin/advisor/sessions/:id/close` (`agent_messaging.manage`) stops the advisor as an operator (see *Failures always reach the caller*) and returns the session detail. On a closed session it is a no-op; a failed one stays failed and its caller is not told again.
- `daemon.open` counts the daemon sessions that are neither closed, failed nor unknown; `truncated` is true only when more than 200 sessions match.

### Portal instruction read and processing receipts

Authenticated `POST /host/agent-sessions/:id/events` also accepts `message_read` and
`message_processing` with `payload.message_id`. These are explicit AI reports. The
message must belong to the authenticated session, have durable `accepted` status,
and match the session's active upstream turn. Invalid/missing correlations fail with
`agent_message_not_active` (409) or validation failure. Retries use the original
`client_event_id` and payload, including after a completed turn; a new event cannot
revive old work. No new database fields or transport-generated read receipts exist.
Portal/Admin/Companion timelines carry these events under existing transcript gates.
The UIs correlate them and `assistant_message.message_id` to each outgoing bubble;
uncorrelated replies and receiver keep-alives never advance a message's read status.

## Iris Chat

A general chat on the fleet's own accounts, private to each console user. [chat.md](chat.md)
is the contract: routes, shapes, the live stream and the runner protocol. Everything needs
`chat.use`; while the module switch `chat_enabled` is off, everything but `status` and `module`
answers 503 `chat_disabled`. A conversation, message, file or memory of somebody else is 404.

| Endpoint | Contract |
| --- | --- |
| `GET /admin/chat/status` | Availability, engines with models and efforts, the caller's default, limits. |
| `GET /admin/chat/module`, `PUT /admin/chat/module` | `{enabled, voice}`; changing it needs `settings.manage` and stops running answers, or speaking, when off. |
| `POST /admin/chat/voice/prepare` | Downloads the speech models into `chat-voice`, once; `status` shows the progress. |
| `GET /admin/chat/voice/session` | WebSocket for talking, dictation and reading out; same origin, and a session with `chat.use` for as long as it is open. Protocol in chat.md, "Speaking". |
| `GET /admin/chat/conversations`, `POST /admin/chat/conversations` | List (`archived`, `query`, `cursor`; 50 a page) and create with a client UUID. |
| `GET /admin/chat/conversations/:id`, `PATCH /admin/chat/conversations/:id`, `DELETE /admin/chat/conversations/:id` | The branch on show with its running answer; title, pin, archive, selection; delete with messages, files and native sessions. |
| `POST /admin/chat/conversations/:id/messages` | Sends a message, 202 with question, answer and run; 409 `chat_run_active` while an answer runs; deduplicated by `client_message_id`. |
| `POST /admin/chat/conversations/:id/messages/:mid/retry` | Another answer to the same question, 202. |
| `POST /admin/chat/conversations/:id/branch` | Shows the branch with `message_id`. |
| `POST /admin/chat/conversations/:id/seen` | Clears `unread`. |
| `POST /admin/chat/actions/:id/decision` | `{approve}`: decides a card and returns it. The first decision counts; an approval also needs the capability of what it does (`agent_messaging.manage`, `memory.write`, `projects.manage` in a shared project), and is recorded as `chat.action`. |
| `GET /admin/chat/runs/:id/events` | The answer as server-sent events; continues after `Last-Event-ID`. |
| `POST /admin/chat/runs/:id/stop` | Ends it; the text so far stays. |
| `POST /admin/chat/files`, `GET /admin/chat/files/:id`, `DELETE /admin/chat/files/:id` | Raw body up to 30 MiB of any type while `chat-sandbox` answers, otherwise images, PDF and text (409 `chat_file_type`), `?name=`; download; discard before sending. |
| `GET /admin/chat/files/:id/preview`, `GET /admin/chat/files/:id/pages/:page` | What a file shows: a table, pages as PNG, text; drawn by `chat-sandbox`. |
| `GET /admin/chat/conversations/:id/files.zip` | Files the assistant made, `?message=` for those of one answer. |
| `GET /admin/chat/documents/:id`, `PUT /admin/chat/documents/:id` | A document beside the chat, `?version=`; the user's change is a new version, 409 `chat_document_changed` when somebody was faster. |
| `GET /admin/chat/agents` | Who can take work: `agents` that are there, and `hosts` that can start one, with `recent` directories. Needs `agent_messaging.manage`. |
| `POST /admin/chat/documents/:id/handover` | `{id, version, task, to}` for a running agent, or `start: {host_id, engine, title, directory?}` instead of `to`: sends the document word for word and returns the card, already carried out. The same `id` sends nothing twice. Needs `agent_messaging.manage`; 409 `chat_handover_long`, `chat_run_active`, `chat_host_unavailable`. |
| `GET /admin/chat/documents/:id/view` | Its isolated preview, for the console's own frame only: opaque origin, no network, no cookie. |
| `GET /admin/chat/documents/:id/download` | `?format=source`, for a text also `docx` and `pdf`. |
| `GET /admin/chat/conversations/:id/export` | The branch on show: `?format=md`, `docx` or `pdf`. |
| `GET /admin/chat/search` | `?query=`, `?project=`: messages that hold every word, one per conversation, at most 40; `complete` is false when the 15 seconds were over. |
| `POST /admin/chat/import`, `POST /admin/chat/import/known` | Conversations of claude.ai or ChatGPT, read by the page, up to 100 or 40 MiB at a time; what came in before is skipped. |
| `GET /admin/chat/projects`, `POST /admin/chat/projects`, `GET /admin/chat/projects/:id`, `PATCH /admin/chat/projects/:id`, `DELETE /admin/chat/projects/:id` | Instructions, files and memories shared by conversations. Deleting one keeps its conversations. A change of the instructions names `instructions_version`; 409 `chat_project_changed` carries the text that is there now. |
| `DELETE /admin/chat/projects/:id/files/:file` | Removes a file of a project; `POST /admin/chat/files?project=` adds one, and `?replaces=` names the file it may replace (409 `chat_project_file_exists`). |
| `POST /admin/chat/projects/:id/fleet`, `DELETE /admin/chat/projects/:id/fleet` | Shares the files and instructions with agents through a fleet project, `{slug}` or `{create: true}`, and returns `project` and what was `renamed`; `DELETE` copies them back and leaves the fleet project alone. Needs `projects.read` and, to connect, `projects.manage`; 409 `chat_project_connected`, `chat_project_file_size`, `chat_project_fleet_gone`. |
| `POST /admin/chat/documents/:id/project` | `{version?, replaces?}`: keeps the document as a file of its conversation's project. |
| `GET /admin/chat/tasks`, `POST /admin/chat/tasks`, `PUT /admin/chat/tasks/:id`, `DELETE /admin/chat/tasks/:id`, `POST /admin/chat/tasks/:id/run`, `POST /admin/chat/tasks/preview` | Texts the chat sends as its user at set times, at least 15 minutes apart; `run` sends one now, `preview` names the next times. |
| `GET /admin/chat/push`, `POST /admin/chat/push`, `DELETE /admin/chat/push`, `POST /admin/chat/push/test` | Web Push for the user's own browsers; only the push services of browser vendors are accepted. |
| `GET /admin/chat/memories`, `POST /admin/chat/memories`, `PATCH /admin/chat/memories/:id`, `DELETE /admin/chat/memories/:id` | What the chat remembers about the caller; every change returns the list. |
| `GET /admin/chat/settings`, `PUT /admin/chat/settings` | `{instructions, memory_enabled, selection}`. |
| `GET /chat`, `GET /chat/:id` | The short address: 302 to `/admin/chat` and `/admin/chat/:id`. |
| `POST /internal/chat/mcp` | MCP for the CLI of one running answer. The bearer token of that answer is the only way in and ends with it. Not a console route. |

## Chatty personal product assistant

Owner/Admin only through always-enforced `chatty.use`; settings require
`chatty.manage`. All endpoints use the current admin cookie and user ownership.
Chat content is encrypted and never broadcast on global admin WS.

| Endpoint | Contract |
| --- | --- |
| `GET /admin/chatty/status` | Visibility, actual provider/engine/model/runner readiness, knowledge digest and `active: {id, phase} \| null` (the caller's running request, so a closed panel can show it). |
| `GET /admin/chatty/starters` | Query `page?`, `kind?` (strict; other parameters 422). `{needs_you: [{id, label, detail?, prompt, count, tone}], failed: string[], calm, page: [{label, prompt}]}`: the Overview's non-zero "Needs you" rows read with the caller's capabilities (same sentence and count), the names of sources that failed, whether every readable source answered zero (false when none was readable), and questions for the page. Requires `chatty.use`. |
| `GET /admin/chatty/session` | Current generation, selection, last 100 events, active request (`{id, status, generation, steps, phase, started_at, pending_action_id}`); optional before cursor. |
| `PUT /admin/chatty/selection` | engine/model, each nullable; null engine selects automatically. |
| `POST /admin/chatty/messages` | client_message_id UUID, generation, text, optional typed page/entity context (`kind` host, project, skill, account, workflow, workflow_run), optional `mentions: [{kind, id}]` (at most 5; host, account, project, workflow, skill); deduplicated durable queue admission. Mentions the caller cannot read, or that do not exist, are dropped and counted in a status step. |
| `POST /admin/chatty/runs/:id/answer` | generation and text; resumes the user's pending question. |
| `POST /admin/chatty/runs/:id/cancel` | Stops the user's request; completed changes remain. |
| `POST /admin/chatty/actions/:id/decision` | `{generation, approve, confirm_text?, note?}` (strict; both strings ≤500). Applies only to the user's current unexpired action. Approving a `danger` preview requires `confirm_text` equal to its `preview.confirm_text`, otherwise 409 `chatty_confirm_text` and nothing runs. `approve:false` with an optional `note` re-queues the run for one closing answer. |
| `POST /admin/chatty/proposals/verify` | proposal (opaque action-button token). Read-only re-check for the current admin session and conversation generation; returns `{available:false, reason, detail}` or `{available:true, action, risk, label, title, summary, confirm_label, confirm_text, target, plan, params, expires_at}`. Executes nothing. |
| `DELETE /admin/chatty/session` | Deletes all content (the current conversation and every archived one), cancels work and advances the generation across devices; content-free retry tombstones remain. |
| `POST /admin/chatty/conversations` | New chat: archives the current conversation (read-only from then on), cancels its active request into it and advances the generation. `{generation, archived}`; an empty conversation is not archived and keeps its generation. |
| `GET /admin/chatty/conversations` | `{generation, limit, conversations: [{generation, title, current, created_at, updated_at}]}`: the current conversation (when it has events), then archived ones newest first; at most 50, none older than 90 days. |
| `GET /admin/chatty/conversations/:generation` | Optional `before` cursor. `{generation, current, read_only, title, created_at, updated_at, events, has_older}`; 404 for a deleted, foreign or expired conversation. |
| `DELETE /admin/chatty/conversations/:generation` | Deletes one conversation. Deleting the current one cancels its request and starts a new conversation. `{generation, deleted}` (`generation` is the current one afterwards); 404 when it does not exist. |
| `GET /admin/chatty/events` | Cookie-authenticated personal SSE change notifications; reconnect fetches the canonical snapshot. |
| `GET /admin/chatty/sources/:id` | Authorized read of a source in the build's private knowledge corpus. |
| `GET /admin/chatty/settings` | Installation settings and limits. |
| `PUT /admin/chatty/settings` | enabled, engine_order (all four once), concurrency (1–2), queue_limit (1–100), steps (2–24), timeout_seconds (30–120). |

409 means stale generation, changed action target, expired decision, conflicting
request or (`chatty_confirm_text`) a danger approval without the exact typed name.
503 means no usable AI access. Queue admission has no success semantics:
only a committed action receipt proves a mutation. Detailed lifecycle, supported
tools, exclusions and rollout requirements: [Chatty](chatty.md).

Chatty history is kept per conversation: the newest 50 archived conversations,
each for 90 days after its last activity, independent of the server history
retention (`history_hours`), which only drives the reconciliation of stale Chatty
runs. Server retention and the owner-runtime retention remove expired
conversations by generation (events, tombstoned runs and the
`chatty_conversations` row).

An `answer` event body may carry `elements` (and `elements_omitted`, a count of
references the server refused). Each element is server-built:
`{type:"link", kind, label, path}` or `{type:"suggestion", text}`. `kind` is one of
`host`, `project`, `skill`, `subagent`, `command`, `output-style`, `workflow`,
`workflow_run`, `account`, `manual` or `page`. `path` is relative to the console
base (`/hosts/7`, not `/admin/hosts/7`) and comes only from a fixed route template;
`label` is derived from the stored entity name, never from model output. The model
names targets symbolically; a reference resolves only when the entity exists, is
not internal and the caller's role holds its read capability. Elements are stored
encrypted with the event, follow reload/multi-tab snapshots and are deleted by
`DELETE /admin/chatty/session`. A suggestion is sent as an ordinary user message;
it never approves an action.

An element may also be an entity card (at most three per answer):
`{type:"card", kind, kicker, title, status: {label, tone} | null, updated: {label, at} | null,
fields: [{label, value, tone?}], meters: [{label, percent, resets_at}], path, link_label}`.
`kind` is `host`, `account` or `workflow_run`; the model writes only
`{type:"card", kind, ref}` and the server reads the entity with the caller's read
capability (`hosts.read`, `auth.read_metadata`, `workflows.read`). `tone` is
`success`, `warning`, `danger` or `neutral`; at most six fields and three meters,
`percent` is 0–100, times are ISO 8601. `ui_links_check` accepts `cards` beside
`links` and reports their availability.

An element may also be an action button:
`{type:"action", action, risk, label, params, proposal, expires_at}` (at most three per
answer). `action` is one of `hosts.filter`, `activity.host`, `host.engine.enable`,
`host.engine.disable`, `host.auto_update`, `host.insecure.close`, `account.verify` or
`versions.check`; `risk` is fixed per action (`safe` navigation, `confirm`, or
`danger`); `params` are canonical entity IDs. The model proposes only
`{type:"action", action, params}`; the server validates the registry entry, the
entity, the role capability of the existing admin route, the engine master switch
and that the change is not a no-op, then writes the label and signs `proposal`
(HMAC with the active encryption key, bound to admin user, admin session and
conversation generation; valid 15 minutes). The console runs `safe` actions as
navigation. For any other action it calls `POST /admin/chatty/proposals/verify`,
shows the returned description for confirmation (typing `confirm_text` for
`danger`), re-verifies on confirm and then calls the existing endpoint for the
operation: `POST /admin/hosts/:id/engines`, `POST /admin/hosts/:id/auto-update`,
`POST /admin/hosts/:id/insecure/disable`, `POST /admin/accounts/:id/verify` or
`POST /admin/versions/check`. Chatty's own server never executes these operations
and records no Chatty receipt for them.

**Presentation fields.** Every field is server-built from the tool registry, the
parsed arguments, the target snapshot and the tool result, never from model prose;
older events lack them.

- `active.phase` is `queued`, `thinking` (a model turn), `tool` (a tool or an
  approved change is executing in this API process), `waiting_input` or
  `waiting_confirmation`; `started_at` is the run's creation time and
  `pending_action_id` names the pending action while waiting for confirmation.
  `tool` is an in-process overlay. Both SSE paths notify on phase changes.
- A `status` progress event: `{text, activity: {kind, label, target?}, engine,
  model, fallback}`. `kind` is `discover` (tool discovery), `docs` (documentation),
  `read` or `check`; `label` is human ("Read host web01.example.org", "Searched the
  docs: Hosts") and `text` repeats it for older clients; `target` is
  `{kind, id, name}` when the step concerns one entity. A failed step is
  `{text, error: true, activity: {kind: "error", label: "Couldn't read host 8: …"}}`.
  Terminal statuses are `status: cancelled|failed|unknown`.
- An `action` event adds `preview: {title, target, changes, consequences, risk,
  confirm_label, confirm_text}`. `target` is `{kind, id, name, label, href?}` or
  null (`href` is base-relative, like element paths); `changes` are display strings
  `{field, label, before, after}` (bounded, never JSON); `risk` is `confirm` or
  `danger`; `confirm_text` is the exact text to type for `danger`, otherwise null.
  The event's `before` holds only the changed fields of the target;
  the complete snapshot stays sealed for the execution-time target check.
- A `result` event adds `outcome` (`approved`, `rejected`, `applied` for
  `succeeded`, `refused` for `failed`, `unknown`) and `summary: string[]`
  (for example "Codex removed from web01.example.org"); a rejection carries `note`.

Risk is derived from the change, not the tool flag: removing an engine from a
host, any `*_delete`/`*_remove` tool, retiring an account, changing a host's
`secure` flag, turning off TLS verification for a host, suspending an engine
fleet-wide and disabling an admin user are `danger`. A `danger` change always waits
for confirmation, also from a tool that would otherwise run directly. Without
`confirm_text` a danger card cannot be approved (409 `chatty_confirm_text`, whose
message asks to reload).

The typed administration registry includes confirmed mutations for workflow
definitions, quota policies, server retention and fleet supervisor
configuration. Workflow runs and recovery are observable; launching
work, creating/reactivating schedules and activating task recovery remain
excluded. Retention-run success is admission of an asynchronous product cleanup,
not evidence that deletion completed.

Route-level Zod validation errors return HTTP 422 with `validation_failed`, including invalid Agent Messaging discovery limits (1–50). They are client argument errors rather than HTTP 500 transport failures.

## Android remote conversations

See [Android companion](android-companion.md#hosts) for the device-bearer host/start contract and logical Portal conversation projection. Migration 0052 adds `host_daemon_portal_bindings`, `companion_daemon_follows` and encrypted `host_daemon_operations.portal_content_enc`; it preserves existing sessions and permits safe retries. Remote conversations are owned by the paired administrator and retain real Portal events across native launches.

### Kimi headless prompt size

Kimi Code before 2.11.0 accepts headless prompts only through argv, and the
server does not know which release a host will run. Kimi daemon starts and
follow-up turns reject input above **100000 UTF-8 bytes** at acceptance with
HTTP 422 (`validation_failed`, `param: prompt`). The limit applies to agent,
WebUI, companion and internally staged starts. Other engines keep their own
limits. Wake/Schedules accept at most 30000 UTF-8 bytes and peer
instructions at most 32 KiB. Generated workflow coordination prompts also enforce
the Kimi byte limit before queue acceptance. Both wrapper workers also check the
fully rendered Kimi prompt (including delivery framing and session titles) before
exec and report `Kimi prompt exceeds 100000 UTF-8 bytes` on failure, unless the
installed Kimi Code proves to be 2.11.0 or newer.

### Daemon working directory

Remote starts use an explicitly supplied `cwd`, then the host daemon's configured
`default_cwd`. When both are empty or omitted, the wrapper resolves the home
of the daemon service user on that host. The systemd service also starts in that
user's home. Explicit paths must remain absolute and exist on the remote host;
an invalid explicit path fails rather than falling back. Registration retains
the resolved native working directory for subsequent resumptions. This applies
to WebUI, companion and agent starts for Codex, Claude, Grok and Kimi.

### Persistent daemon on insecure hosts

The daemon stays connected outside an insecure access window and reports
`access: {allowed, reason, secure, enabled_until}` separately from transport
health. A connected, locked daemon is yellow (Online · Zugriff gesperrt).
Only status, heartbeat, stop and existing acceptance/result receipts are
allowed outside the window; new starts, offers, acceptance and resume require
an open window. Provider credential distribution retains its existing gate.

WebUI uses the existing host-window activation. Authenticated agents on any
active secure host without a secret scope may grant a window with
`host_insecure_enable(host_id, reason, duration_minutes?)` through cxx-agent, for
Codex, Claude, Grok and Kimi alike, and end their own grant early with
`host_insecure_revoke(grant_id)`. Insecure and scoped callers cannot grant, and a
server-internal host is never a target.

- **Deadline:** the later of the current deadline and now + duration, so
  repeated calls never stack past 480 minutes and a grant never shortens a
  window. Duration defaults to the target's stored value, bounded to 0–480.
- **Stored duration:** a grant never changes the host's stored
  `insecure_window_minutes`. While the window is open, the host's own traffic
  still slides it by that stored value, as for any open window.
- **Zero:** grants nothing and writes nothing (not even the Disable fence);
  it returns the current deadline with `grant_id: null`.
- **One grant per agent and host:** repeating extends it under the same
  `grant_id`.
- **Revoke:** the window falls back to the later of what stood before the
  first agent grant on the open window and the other agents' live grants, and
  closes (restoring a Disable fence) when neither is left. A window that was
  already open before the grant keeps at least now + its stored duration, the
  slide host traffic would have given it, so a revoke is never a Disable.
  Any operator act on
  the window after the grant (approval, enable, extend, domain allow, fleet
  window, re-registration) supersedes it: revoking then leaves the window
  alone. Only the granting agent may revoke; another agent's `grant_id` is
  404 `insecure_grant_not_found`. Idempotent.
- **Audit:** source host, agent, session, target, duration, reason, grant id
  and the deadlines before and after (`admin.host.insecure_enable`,
  `admin.host.insecure_revoke`).

A daemon heartbeat never renews an open window. What slides an open window
is the host's own traffic, admitted through the insecure-window check, which
moves it to at least now plus the stored host duration. Work the daemon
accepted while the window was open may finish after it closes, and a
retained native conversation keeps its idle/question timeout, but neither
starts a new turn once the window is closed (`daemon_insecure_window_closed`).
Manual Disable stops the sliding until an explicit enable/approval; accepted
work may finish.
Natural fleet-window expiry preserves a later renewed host grant; explicit
fleet closure removes it. No automatic provider session or credential sync is
kept alive merely because the daemon is online.

- `POST /host/agent-sessions/:sessionId/agent-messaging/insecure-enable`: bridge-authenticated secure-source grant; body `{host_id, duration_minutes?, reason?}` (`reason` 1–500 characters, optional on the wire for older cxx; the tool requires it), result `{host_id, grant_id, granted_minutes, enabled_until, previous_until, window_minutes}` where `window_minutes` is the host's stored sliding duration, which the grant leaves unchanged (before 2026-12-15 it echoed the granted minutes, which were also stored). The owner commits the grant row (`insecure_agent_grants`), host window and audit together, rechecking the exact bridge credential, session binding, active secure caller without a secret scope (403 `insecure_grant_outside_scope`) and active non-internal target inside the serialized command. New work errors use `daemon_insecure_window_closed`.
- `POST /host/agent-sessions/:sessionId/agent-messaging/insecure-revoke`: body `{grant_id}`, result `{grant_id, host_id, revoked: true, window_changed, enabled_until}`. Only the granting agent address; any other id is 404 `insecure_grant_not_found`. Rechecks the caller's bridge inside the serialized command; revoking only narrows access, so it needs no secure caller.

## Local session housekeeping

- `GET /admin/session-housekeeping` returns effective fleet rules for Codex, Claude, Grok and Kimi, plus `stalled`: hosts with cleanup on and no completed run for 7 days (`host_id, fqdn, engine, reason, skipped_since, observed_at`), longest first.
- `POST /admin/session-housekeeping/:engine` saves a complete fleet rule (settings.manage).
- `GET /admin/hosts/:id/session-housekeeping` returns effective rules, fleet values, overrides and `last_runs`, the last report per engine or null (hosts.read).
- `POST /admin/hosts/:id/session-housekeeping/:engine` saves a complete host rule or `{ "inherit": true }` to reset it (hosts.manage).
- `POST /host/session-housekeeping/inspect` returns the current effective policy and protected native IDs: every running session of this host and engine, the native session of a live watchdog or open quota stop, and an address's last native session while the address has a live hold (a wake schedule that is not deleted, a live watchdog, open work or dependency, a reboot in flight, an unsettled bus message, a bus message settled `ambiguous` or with an `unknown` task result, which a redrive or fresh-start grant resumes there, a host-daemon session the relay may still deliver to, which every standing agent is) or was seen within this host's `retention_days`. An idle, unheld address older than that protects nothing; work sent to it later is settled dead by the host (`native_transcript_missing`), never started fresh.
- `POST /host/session-housekeeping/reserve` reserves this host/engine with a durable UUID journal token and returns a fresh protection snapshot.
- `POST /host/session-housekeeping/release` releases only the matching token.
- `POST /host/session-housekeeping/report` records, per engine, bounded counts and bytes, the outcome and reason codes and `skipped_since`; anything else (paths, process names, free text) is dropped.

Host requests use the host API key, host/IP policy and engine assignment/master switch. Host maintenance does not extend an insecure interactive window. Rules contain `enabled`, `retention_days` (1–3650), `max_bytes` (1 MiB–1 TiB), and `min_age_days` (1–retention_days). Defaults are enabled, 30 days, 5 GiB and 7 days, separately per engine/local user. Overrides replace the entire rule; disabling preserves its durations. API responses identify source (fleet/host) and return fleet and override values.

Wrapper configs carry the effective rule in optional `session_housekeeping`; absence disables automatic housekeeping for older servers. cxx executes locally, at most daily after a successful pass. Age uses the latest native metadata/artifact modification, retaining all files in parent/subagent bundles together. Age-expired sessions are removed first, then oldest eligible bundles until the session-file budget is met. Index/database sizes are excluded from the selection budget but corresponding rows and physical SQLite space are reclaimed.

Pins, incomplete session metadata, open native goals, queued native work, live sessions and the last native transcript of every known fleet address are protected. This includes paused schedules and later peer/Portal continuations. Protected or young sessions can exceed the budget. An active native process skips its engine, except Claude, where it protects the session it has open and neither launches are refused nor a reservation is taken; unavailable protection or an unsupported schema prevents deletion. Launch/resume guards and server reservations fence removal; a durable journal quarantines files before deleting associated indexes, then unlinks them. Interrupted operations recover using the same token without retrying native work. Unknown data formats are skipped instead of guessed.

## Planned reboot handoff (protocol 1)

### Skill-read gate

Three entry calls are refused until the calling native session has read the
family's Skill through the fleet MCP (fleet guidance stage 2, card #7):

| Call | Server path | Skill |
| --- | --- | --- |
| `agent_reboot`, `cxx reboot` | `POST /host/agent-sessions/:id/agent-messaging/reboot/prepare` (arm, status, restore and disarm are not gated) | `skill://reboot-safe` |
| `agent_conf_open` (also with `join_existing: true`) | `POST /host/agent-sessions/:id/agent-messaging/conf/open` | `skill://conference` |
| `schedule_create` or `schedule_update` with `persistent: true` | MCP `tools/call` | `skill://wake-cron` |

A read is a successful MCP `resource_read` tool call or `resources/read` of the
manifest `skill://<slug>` (a support file `skill://<slug>/<path>` does not
count), or `skill_retrieve` with that slug, made with the broker's
`X-Agent-Session-Id`; it counts for that session id for 7 days. The refusal is
HTTP 409 (an MCP tool error with `structuredContent.error`) with
`code: "skill_read_required"`, `skill: "skill://<slug>"`, `tool` and a message
saying how to read it; nothing was done, and the same call succeeds after the
read. The gate applies only to a session that has reached `/mcp` with its
session id: a call without a native principal, or from a session that never
used the fleet MCP (a disk-only Skills transport), is not gated, because no read
could satisfy it. Receipts are held in the API process's memory; after an API
restart a session reads the Skill once more.

The code-managed `reboot-safe` Skill is listed and retrieved through the ordinary
Skill API at `skill://reboot-safe` for Codex, Claude, Grok and Kimi. It documents the
existing one-use lifecycle and ownership reconciliation without granting reboot
authority or enabling scope coordination. The Skill ships with the API image.

All four engines advertise `adapter_capabilities.reboot_protocol_version: 1`.
Current bridge tools `agent_reboot` and `agent_reboot_status` map to
`POST /host/agent-sessions/:id/agent-messaging/reboot/prepare`,
`POST /host/agent-sessions/:id/agent-messaging/reboot/arm`,
`POST /host/agent-sessions/:id/agent-messaging/reboot/status`,
`POST /host/agent-sessions/:id/agent-messaging/reboot/restore` and
`POST /host/agent-sessions/:id/agent-messaging/reboot/disarm`.
Prepare accepts `{request_id, boot_id, reason, continuation}`; arm accepts
`{request_id}`; status/restore accept `{}`. Authentication and current native
binding are required. One active reservation per host; UUID/body replay is
idempotent. Watchdog/enabled persistent recovery conflicts return 409.

Host-authenticated `POST /host/reboot-handoffs/ready`, `POST /host/reboot-handoffs/observe`,
`POST /host/reboot-handoffs/disarm` and `POST /host/reboot-handoffs/finish` accepts
`request_id`; ready also requires the new `boot_id`; finish takes `failed` and
optional explicit `task_result`. Normal host, engine and access gates apply.
Readiness polling is bounded locally, never a repeat of native execution.
`POST /host/agent-sessions` accepts `reboot_request_id` and `reboot_boot_id` for an
armed handoff with matching host/user/engine/cwd/native UUID. Its transaction
fences the old launch and transfers original accepted work IDs and claims once.
Duplicate registration must use the same new launch credentials. A second new
launch, same boot, canceled work or expired handoff is rejected.

Codex unattended `exec resume` continuations use the existing headless auth,
quota and approval rules. Codex and piped Claude continuations restore the original
Portal message/status/reply IDs and peer claims through one elected local MCP
receipt owner even without an automatic adapter. That owner neither registers
receiver readiness nor claims or resubmits new work. Headless and piped Claude
launches retain `StopFailure`/`SessionEnd` reporting; channel identity hooks remain
specific to receiver launches.

Kimi reboot journals validate native ids as `session_<UUID>` and preserve the
prefix through the one-use handoff; other engines retain UUID native ids.

Agents page session rows include nullable `reboot` with `request_id`, `state`,
`old_session_id`, `new_session_id`. Planned work is `reboot_hold` until transfer;
it blocks later FIFO delivery and never falls into normal lease-loss redelivery.
Unclaimed handoffs expire after 24 hours. Finished transport without an explicit
work result remains unknown. See [reboot-resume.md](reboot-resume.md).
## System Spawn (new-system provisioning)

Off by default: `versions.host_spawn_enabled`. The operator enables it under
**Settings → Hosts → Host setup by agents**. Only authenticated active VIP
source hosts may use it; turning a host's VIP flag on therefore needs
`hosts.security_transition`, the capability that registers hosts. New targets are non-VIP; source privilege is never inherited.
The server prepares installation material; the calling agent performs SSH itself.
No SSH credentials are sent to the server and provisioning never starts an agent task.

`host_spawn_prepare({fqdn, engines, secure?, client_message_id, daemon?, secret_scope?})` creates
only new hosts. Engines must be a nonempty subset of `codex|claude|grok|kimi` (all four together are supported) and obey
fleet master switches. `secure` defaults to true; false uses the existing initial
30-minute insecure window. Known FQDNs fail without rotation or modification.
A stable UUID and identical normalized input replay the same operation. Different
input with the same UUID conflicts. Host, installer, daemon settings and operation
are committed together; sensitive material is secretbox-encrypted at rest.

Daemon modes: `{mode:"none"}` (default), `{mode:"permanent",username,default_cwd}`,
or `{mode:"timed",username,default_cwd,duration_minutes}` (1–10080 minutes).
The user and absolute working directory must exist on the target. Daemon setup
requires Agent Messaging and Linux/systemd. `setup_script` downloads the existing
one-time installer to a temporary file, checks download success, installs under
the service user, then installs the system daemon as root with that user's signed
config paths. Execute this script over SSH; daemon modes require root.

`secret_scope` limits the new host's MCP secret tools; see
[Per-host secret scope](#per-host-secret-scope). A restricted source host passes
its own scope on and cannot create a wider one.

Response: `operation_id`, `host_id`, `fqdn`, `engines`, `secure`, `secret_scope`
(the normalized requested scope, only when one was requested; an inherited
scope is applied but not echoed, read it with `GET /admin/hosts/{id}/secret-scope`), `daemon`,
`installer` (token, URL, command, expiry), `setup_script` and `setup_steps`.
`host_spawn_status({operation_id})` is scoped to the source host and reports
`state` (`registered|installer_downloaded|installed`; `installer_downloaded` means the launcher passed its preflight and claimed the installer), `installer_used`,
`setup_completed_at`, `daemon_connected`, `daemon_deadline_expired` and
`daemon_expires_at` plus setup material.
`installed` is an authenticated report from the successful target installer;
`daemon_connected` requires a fresh heartbeat. Neither proves a task succeeded.
Start the actual task separately with `agent_spawn`.

To recover a consumed/expired installer use
`host_spawn_status({operation_id,renew_installer:true,client_message_id})` with a
stable renewal UUID. Live unused installers cannot be renewed. Retries replay
the renewal receipt; keys are not rotated. Once renewed, obtain material through
status rather than replaying the original prepare call. After a timed daemon has
expired, the returned setup script repairs the installation and reports the expiry
without reinstalling or reactivating that daemon. The original deadline stays fixed.
Revoked VIP or disabled
feature blocks setup access, including the installer GET and claim before token consumption.
Already installed targets remain intact. Source deletion retains provenance and
blocks installer access; target deletion removes the provisioning record.

Timed daemon lifetime starts at its first successful authenticated connection.
The UTC deadline is stored in daemon settings and locally by the wrapper.
Reconnects/reboots do not extend it. At expiry new starts, offers, acceptances and
remote continuation are refused; queued/unaccepted starts are canceled. Accepted
work and durable result receipts drain, then the service exits normally. During
an outage no new work starts; result replay can keep an expired daemon alive until
connectivity returns. Existing idle/question timeout and engine/access policies
still apply. Host registration, installation and auth are not removed.

Admin APIs: `GET /admin/host-spawn/state` (`admin.read`) and
`POST /admin/host-spawn/state` with `{enabled:boolean}` (`settings.manage`).
The target installer reports completion using `POST /host/spawn/setup-complete`
with its own host API key. The callback follows cxx's IPv4-first transport policy
(with a dual-stack fallback) and the installer's TLS policy, preserving the host's
existing source-IP binding. This endpoint remains available for already installed
targets when the spawn switch is turned off. Audit events contain source/target
IDs and operation UUIDs, never installer tokens or host API keys.


## Agent chat: attachments and explicit attention

Existing operator-to-agent chat accepts optional `metadata` with `attachments` (up to ten UUIDs), `reply_to` (a conversation event cursor) and `choice_value` (a stable question choice value). Agent events accept attachments and reply references directly. `waiting_input` supplies `answer_mode: buttons|text|both` plus `choices: [{label,value}]`; legacy `options` remain supported. Buttons send the stable value. The first queued answer wins and exact retries are idempotent.

`severity: important|critical|blocker` plus a stable `notice_id` classifies a message as Needs you.

Use `agent_portal_say` for proactive messages and `agent_receiver_reply` for an operator instruction. Both accept `important: true` to highlight the message red in chronological order. Follow preferences, unread counts and delivery behave like any other reply. Use `agent_portal_ask` for a question with answer controls.

The highlight asks the operator to read one message; it is no Needs you item and no count. It ends only with an explicit acknowledgement (**Got it** in the console, `…/important/acknowledge`), stored as an `important_acknowledged` event, so it holds on every device. An open notice keeps its own **Mark resolved** and stays highlighted until resolved.

Ordinary questions do not imply urgency. Unresolved notices remain visible for offline/ended sessions and retain their existing conversation context until explicitly resolved. Opening a chat, answering a question or receiving another reply does not resolve these notices. Resolution names one notice. Push deduplicates per notice and severity; repeated identical notices do not create repeated alarms.

Attachment uploads use a caller-generated UUID, declared filename/MIME/size and optional SHA-256. Create, upload base64 chunks of at most 4 MiB at the returned offset, then seal. Chunk validation accepts the full advertised size without recursive regex processing; malformed base64 and oversized chunks return validation errors. Exact chunk retries are accepted; different bytes/metadata under an existing ID are rejected. Only sealed attachments from the authenticated author and same conversation may be attached to an event. Defaults: ten files, 100 MiB/file, 250 MiB/message, 15 minutes/media. Limits endpoints report effective file/message limits. Original bytes and names are preserved; downloads require the conversation's existing authorization and support HTTP byte ranges. Pending uploads expire after 24 hours; linked files follow conversation retention.

- `GET /admin/agent-chat/limits` — Effective upload limits (admin session).
- `GET /companion/v1/agent-chat/limits` — Effective upload limits (paired device).
- `POST /admin/agent-sessions/:id/attachments` — Create/resume upload: {id,name,mime_type,size_bytes,sha256?}.
- `POST /admin/agent-sessions/:id/attachments/:attachmentId/chunks` — Upload {offset,content_b64}; returns persisted uploaded_bytes.
- `POST /admin/agent-sessions/:id/attachments/:attachmentId/seal` — Seal completed bytes after SHA-256 verification.
- `GET /admin/agent-sessions/:id/attachments/:attachmentId` — Return name, MIME, size, SHA-256, upload offset and processing status.
- `GET /admin/agent-sessions/:id/attachments/:attachmentId/content` — Stream original or ?variant=transcript.json|frame-NN.jpg; optional inline=1 for safe media. File variants return their stored bytes directly, including JSON transcripts. A valid byte range returns HTTP 206 with the corresponding Content-Range.
- `DELETE /admin/agent-sessions/:id/attachments/:attachmentId` — Discard the authenticated author's unlinked upload.
- `POST /companion/v1/agents/:id/attachments` — Create/resume upload: {id,name,mime_type,size_bytes,sha256?}.
- `POST /companion/v1/agents/:id/attachments/:attachmentId/chunks` — Upload {offset,content_b64}; returns persisted uploaded_bytes.
- `POST /companion/v1/agents/:id/attachments/:attachmentId/seal` — Seal completed bytes after SHA-256 verification.
- `GET /companion/v1/agents/:id/attachments/:attachmentId` — Return name, MIME, size, SHA-256, upload offset and processing status.
- `GET /companion/v1/agents/:id/attachments/:attachmentId/content` — Stream original or ?variant=transcript.json|frame-NN.jpg; optional inline=1 for safe media. File variants return their stored bytes directly, including JSON transcripts. A valid byte range returns HTTP 206 with the corresponding Content-Range.
- `DELETE /companion/v1/agents/:id/attachments/:attachmentId` — Discard the authenticated author's unlinked upload.
- `POST /companion/v1/agents/:id/notices/resolve` — Resolve {notice_id,client_event_id} explicitly; admin/device authorization.
- `POST /companion/v1/agents/:id/attention/dismiss` — Dismiss a terminal-approval attention {event_cursor}; admin/device authorization. The bundled app has no button for it yet.
- `POST /companion/v1/agents/:id/important/acknowledge` — Acknowledge an important message {event_cursor}; `agent_portal.manage`. Same receipt as `POST /admin/agent-sessions/{id}/important/acknowledge`.
- `POST /host/agent-sessions/:id/attachments` — Create/resume upload: {id,name,mime_type,size_bytes,sha256?}.
- `POST /host/agent-sessions/:id/attachments/:attachmentId/chunks` — Upload {offset,content_b64}; returns persisted uploaded_bytes.
- `POST /host/agent-sessions/:id/attachments/:attachmentId/seal` — Seal completed bytes after SHA-256 verification.
- `POST /host/agent-sessions/:id/attachments/get` — Host bridge chunk download: {attachment_id,variant?,offset?}; base64 bytes, next_offset, done. At most 4 MiB of the file per answer. The fields stand under `data` only, not at the root as well: a wrapper reads at most 6 MiB of this answer. The room route `…/agent-messaging/chats/:roomId/attachments/get` answers the same way.

Audio and video preparation runs locally in the isolated `media-worker` service with no network. The baked Whisper small model produces timestamped transcript JSON; video also produces up to twenty timestamped JPEG frames. Preparation failure leaves the original downloadable. Host bridge routes require the scoped bridge token, while admin and companion routes enforce transcript/manage capabilities even under compatible authorization.

## Audit corrections: host lifecycle and quota observations

Installer generation completes before the single-use token is consumed. A build
failure remains retryable; an invalid mint request preserves existing tokens,
and successful replacement is transactional. Engine reassignment, API-key
rotation and host deletion revoke old installers. Redemption checks the current
assignment, status and temporary expiry. A delivered installer remains single
use after client SIGKILL; abandoned unprovisioned hosts are reclaimed by lifecycle
cleanup, and a new installer can be minted.

Temporary-host credentials expire after two hours without authenticated contact.
Contact renewal and cleanup recheck the current host row inside one owner command. Inactivity policy
zero disables only inactivity pruning; expired and never-provisioned records
still expire. Cleanup runs on successful host requests, registration and admin
host listing. All engines and pooled-account provisioning count.

A failed quota refresh preserves the last measured usable observation, its true
`fetched_at`, percentages and provider gates. `refresh_error`,
`refresh_attempted_at` and `cached` disclose the failed refresh; history retains
the failed attempt and its retry cooldown. With no usable observation, quota is
unavailable. The usage worker cancels and drains its active refresh before closing
the database. Existing wrapper age limits still apply to cached observations.

With `quota_week_partition` set to 5 or 7, Codex uses `daily_used_percent` and
`daily_baseline_at`: the nonnegative weekly usage delta from the first usable
UTC-day observation for the same account. Weekly windows may occupy either
provider slot. A day with no usable baseline remains unknown. The daily allowance
is `100 / partition` percent of the weekly budget; the wrapper applies the same
warn/deny threshold, advisory mode and VIP policy as other quota rows. It does not
carry a previous UTC day's reading into the current daily gate.

### Native conversation activity

With the `approval_attention_v1` registration capability, Claude receivers report an opaque `approval_id` while waiting for terminal approval and send a delayed `attention` event with the same ID and `wait_reason: "approval"` once one uninterrupted wait has lasted two minutes and ten seconds (Claude Code blocks an unattended root prompt by itself at two minutes; the margin keeps that block from raising a notice). It enters the ordinary attention push path and appears in current attention only while the matching native session remains in the same approval wait. The transcript retains the event.

Such an attention carries `wait_reason: "approval"` in the session's `attention` and `needs_operator`. An operator message does not clear it, because a reply cannot approve the tool call; it stays current until the native session leaves that approval wait, the operator dismisses it, it is 24 hours old, a close request, or `attention_resolved`. Every other attention clears on the operator's next message as before. The rule survives an API restart: the session row keeps a separate close cursor (`portalAttentionClosedCursor`, rebuilt from `agent_events` on hydrate) beside the reply-cleared cursor. The console's decision bar shows no Reply for it says "Approve or deny in the terminal on <host>" and, for an account with `agent_portal.manage`, offers Dismiss. Only Claude sends this event; Codex and Kimi report an `approval` activity wait without it, and Grok reports none (`docs/engine-parity.md`).

When the wait ends, and who notices:

| Evidence | Who | Effect |
| --- | --- | --- |
| `PostToolUse`, `PostToolUseFailure` or `PermissionDenied` of the waiting agent (the tool's ID when known) | cxx broker | The wait ends. `PermissionRequest` carries no `tool_use_id`; the broker takes the ID from the same agent's preceding `PreToolUse`. |
| `Stop`/`StopFailure` (root) or `SubagentStop` (that subagent) | cxx broker | All waits of that agent end. |
| A new root `UserPromptSubmit` | cxx broker | The root's own wait ends (its prompt holds the root turn). A subagent's open prompt stays: it can outlast root prompts and root turns. |
| The tool's result in the agent's transcript (root: the hook's `transcript_path`; subagent: `<session>/subagents/agent-<agent_id>.jsonl`) | cxx broker, every poll while a wait is open | The wait ends. Claude Code fires no hook when the operator rejects a root prompt (Esc or No), when it blocks an unattended root prompt after two minutes, or when a subagent is stopped while its prompt is open (`TaskStop` or the terminal); each writes the tool's result. The broker matches only the tool ID and keeps nothing of the transcript. A root wait that ends this way reports `idle` until the next root hook. |
| An accepted activity report that is `working`, `idle`, an `input` wait, or an `approval` wait with another `approval_id` | server | The attention closes for good: the server writes `attention_resolved` (source `server`, client event ID `approval-ended:<approval_id>`, summary "The terminal approval wait ended."; hidden in the console, a lifecycle line in the app, and like every attention event it moves `last_event_at`), so a later report of the same approval ID (an older cxx whose broker kept the wait) cannot reopen it. |
| `unknown` activity (expired evidence, receiver disconnect), or an `approval` wait without an ID | server | Hides the attention (it is current only during the matching wait) but does not close it. |
| `POST …/attention/dismiss {event_cursor}` from the console or a paired device (`agent_portal.manage`) | operator | Closes the attention for good: `attention_resolved` (source `portal`, client event ID `attention-dismissed:<cursor>`, summary "Dismissed by the operator."). It approves and denies nothing. |
| The attention event is 24 hours old | server | No longer current in `attention` and `needs_operator`, also while the wait is still reported. Computed on read: nothing is written, and an open view drops it at its next refresh. |

The server cannot tell a wait an older broker never ended from a genuine long subagent wait: both report the same `approval_id`. Such a broker keeps reporting the wait until the session starts anew or ends; Dismiss or the 24-hour limit removes the attention, but a new approval in that session joins the stale wait and raises no notice until it runs a fixed cxx.

Receiver registration negotiates `capabilities.activity_v1` when Portal is enabled and
returns the current numeric `binding_generation`. Capabilities remain fixed for that
receiver generation, including registration retries. Wrappers do not send activity to
servers that omit the capability.

`POST /host/agent-sessions/{id}/activity` uses the existing `X-Agent-Bridge-Token`.
Body: `generation` (receiver UUID), `binding_generation`, `native_session_id`,
`sequence` (positive safe integer increasing per receiver generation),
`state` (`working|idle|waiting|unknown`), `wait_reason` (`approval|input` for waiting,
otherwise null), `source` (`codex-thread|claude-hooks|grok-session|kimi-hooks`), and
`evidence_age_ms` (0..86400000), and optional `receiver_bound` (boolean). Only the
current bound engine, native session and fresh receiver may report. Stale ownership returns 409; duplicate or older sequence
numbers return `{accepted:false}` without refreshing evidence. Successful writes
return `{accepted:true}`. This endpoint does not renew liveness, mark work complete,
change portal turn ownership, or act as watchdog progress.

Session list/companion responses add `activity: {state, wait_reason, source,
changed_at, expires_at, reason}`. The latest observation stays in RAM.
A `receiver_bound` observation (which wrappers report on change only) stays
current while the exact receiver generation is connected. Responses use `expires_at: null`, with disconnect
invalidation instead of a fabricated deadline. Admission and display retain engine,
native-session, binding and receiver-generation checks. Receiver failure, changed native binding and expired evidence
project Unknown. A still-open portal question supplies a `portal-question` input
wait when native state is Idle/Unknown; fresh Working takes precedence.
An `unknown` report whose evidence is 45 seconds old or older and that follows `working`
in the same receiver generation means only that no hook has fired since. The record keeps
it as `quiet_turn`, and lists, apps and rooms (`displayActivityView`) go on showing
`working` with `expires_at` 15 minutes after the last evidence, unless a portal question
is open or the receiver is gone. The supervisor and watchdogs read the stored `unknown`,
so a silent process is never timed on old evidence. Activity
transitions publish `agent_portal.sessions.changed`, without transcript events or
push notifications. Clients age evidence locally using the snapshot server clock.
Companion reconciliation includes observation expiry so refreshed evidence reaches
phones even when the native activity state stays unchanged.
Existing `presence`, `relay_ready`, `active_turn_id` and work receipts retain their
contracts. Offline/Ended take precedence visually; activity never grants send access.

## Orchestrator Feedback

With Skills enabled, managed Skills guidance invokes the shared stored
`fleet-reflect` Skill once before the final work response or managed work-result
delivery, including failed or blocked work, only when an orchestrator tool, a fleet
rule or the guidance failed the agent or could be done better (owner decision D2,
2026-12-15); with nothing to report the agent skips it, and a native child reports
fleet problems to its parent instead. Progress messages, acknowledgements and
result retries do not repeat the review. Codex and MCP-enabled Claude load it through MCP;
Claude without usable MCP, Grok and Kimi use their native synced Skill files. The Skill reviews observed orchestrator/tool
experience, searches reports across statuses, appends materially new evidence or
submits an actionable bug, feature or usability report. No finding means no report
or extra final-response paragraph. Disabled/unavailable feedback leaves useful
findings pending without bypassing the setting or delaying the original result;
reflection does not authorize fixes or deployments. The manifest is published via
`skill_store` (review copy: `docs/skills/fleet-reflect.SKILL.md`); the automatic trigger
takes effect at the host's next instructions sync. This is agent guidance,
not a runtime completion hook or a background schedule.

The independent central inbox provides `feedback_submit`, `feedback_list`, `feedback_get`, `feedback_claim` and `feedback_update` across Codex, Claude, Grok and Kimi. The fleet switch `feedback_enabled` defaults off, hides tools during discovery and blocks calls while disabled. Enable it on the console's **Feedback** page (`/admin/feedback/state`); managed AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md dynamically gain the workflow on the next sync only when usable managed MCP configuration exists. Disabling removes that section on sync without changing canonical authored rules or deleting reports.

Scope: the inbox is only for the orchestrator itself — server, API, console, cxx wrappers (`cdx`/`clx`/`cgx`/`ckx`), fleet MCP tools, runner, communicator/receivers and fleet-served guidance. Problems in other projects, their Skills, hosts or services, and upstream tools (Codex/Claude/Grok/Kimi CLIs, BrowserOS, local hooks) go to `project_feedback_create` or the agent's report to the user. The served section (both feedback modes) and the `feedback_submit`/`feedback_preflight` descriptions say so.
`feedback_preflight` and `feedback_submit` add an advisory `scope_hint` string when the title or component looks out of scope (`api/src/services/feedback/scope-hint.ts`: BrowserOS, "upstream CLI/tool", local hooks, a component that is exactly `upstream`, starts with `project:`/`project/` or an upstream CLI name, or a `skill://` slug that is neither code-managed nor `fleet-reflect`; a report about the served BrowserOS guidance itself is a known false positive). The hint is derived, never stored and not part of the request digest; nothing is rejected or dropped.

Claims are exclusive, token-fenced and renewable for 30 minutes. Updates check the item version and append history. Resolved requires a fix reference and verification evidence; deployment is recorded separately. Host/engine attribution is authenticated; optional agent UUIDs are descriptive. Admin routes use `feedback.read`/`feedback.manage`. No agent is started and no merge or deployment is implied. See [MCP workflow](MCP.md#orchestrator-feedback-workflow) for request/response contracts.

### Feedback admin endpoints

- `GET /admin/feedback/configuration` — feedback mode, explicit runner engine/model, automatic-publication opt-in, revision and token presence; never token material.
- `POST /admin/feedback/configuration` — `{expected_revision, config:{mode,auto_publish,runner_enabled,engine,model}, token?, disconnect?}`. Revision-checked, audited settings; a supplied classic GitHub PAT is secretbox-encrypted. Existing installations retain `source_developer`; fresh baselines select `user`. Outbound reporting and runner use remain opt-in.
- `POST /admin/feedback/preflight` — `{title,component?}`; reads baked build identity and searches open/closed upstream issues. Does not publish or pass the gate.
- `POST /admin/feedback/:id/recheck` — `{expected_version}` queues a User-mode review of this local report, or reconciliation of an uncertain publication. Old developer reports require this explicit selection before entering the pipeline.
- `GET /admin/feedback/state` — activation state (default off).
- `GET /admin/feedback/summary` — `{open, in_progress, blocked}` counts for the console's top-bar chips (`open` as information, `blocked` as the call to decide); expired claims are released first.
- `POST /admin/feedback/state` — set `{enabled:boolean}`; dynamic agent guidance follows on sync.
- `GET /admin/feedback` — filtered, paginated inbox; HTML navigation serves the SPA. `status` takes one status or several comma-separated (`status=open,blocked`, the console's default view); an unknown member is a `422`. The MCP `feedback_list` tool advertises a single status.
- `POST /admin/feedback` — idempotent report submission.
- `GET /admin/feedback/:id` — original report, current claim/outcome and history.
- `POST /admin/feedback/:id` — version-checked triage/comment/outcome update.
- `POST /admin/feedback/:id/claim` — acquire/renew/release; administrative force_release requires reason.
- `DELETE /admin/feedback/:id` — hard-deletes one **closed** item (`resolved|dismissed|duplicate`) and its whole event history. `open`, `in_progress` and `blocked` items, and any item still holding a live claim, return `409 feedback_not_closed`; an unknown or already deleted ID returns `404`.
- `POST /admin/feedback/purge` — bulk delete: body `{statuses:[...closed statuses], older_than?: RFC3339}` (strict; any open status is `422`). `older_than` is compared against `updated_at`, i.e. when the item last changed (normally its closure), not `created_at`.

Both deletes return `{deleted, events, cascaded_duplicates, by_status, ids}`. **Duplicates of a deleted item are deleted with it** (they are always closed, and keeping them with `duplicate_of: null` would break the rule that a `duplicate` names its canonical); they are counted in `cascaded_duplicates`. Items, events and the audit row commit in one transaction: an `admin_events` row `feedback.deleted` / `feedback.purged` records the admin user, criteria, counts and each removed item's id/title/status. The inbox is invalidated through the existing `feedback.changed` WebSocket event. There is no restore path and no MCP tool for this — agents cannot delete feedback, and deleted history is gone. Chatty excludes both routes.

Reads require `feedback.read`; writes require `feedback.manage`. Fields and lifecycle are documented in [MCP.md](MCP.md#orchestrator-feedback-workflow).


## Shared CoCo communicator

The optional signed `orchestrator.communicator_protocol: 1` capability routes managed
CoCo traffic through a per-user Unix socket and one multiplexed server WebSocket.
Provider traffic, session identities and account/refresh ownership retain their existing
contracts. See [communicator protocol, lifecycle and rollout](communicator.md).

### Live topology endpoints

Native process controls:

- `POST /host/native-control/receipt` replays a durable local native-stop receipt using the host API credential. Communicator support and the connection owner must be enabled. The strict body is `{session_id:<uuid>, binding_generation:<nonnegative integer>, native_instance_id:<uuid>, request_id:<uuid>, result:"accepted"|"exited"|"refused"}`. The server revalidates host policy/fingerprint plus the exact session, native instance, binding and existing stop request. It may record an already-ended session's known exit; it never repeats a stop or starts a process. Successful and duplicate receipts return `{recorded:true}`; a delayed `accepted` after `exited` is acknowledged, contradictory outcomes or replaced identities are fenced. The wrapper retains its fsynced receipt journal until this durable acknowledgement, then removes the entry.
- `POST /host/agent-sessions/{id}/native-control` uses the session bridge credential and body `{protocol:1, instance_id:<uuid>, report?:{request_id:<uuid>, status:"accepted"|"exited"|"refused"}}`. The owning wrapper polls every ten seconds only after starting its child. Registration pins the process instance and current binding generation. Timestamp-only checkpoints recheck the live session/address binding, ready status and absent request in the conditional write; a racing change enters the locked path. A replacement binding is refused. `exited` is sent only after the wrapper observes Wait complete; an accepted request is not an exit receipt.
- With Messaging enabled and Portal disabled, a session authenticates its initial native-control poll with its messaging bridge token. The returned instance and binding generation allow the communicator to attach the process for work delivery. The poll returns `request_id: null`. The admin stop action and reports posted to this polling endpoint require Portal.
- `POST /admin/agent-sessions/{id}/stop` requires `agent_portal.manage`, enabled portal/engine and body `{client_message_id:<uuid>, expect:{instance_id:<uuid>, binding_generation:<integer>}}`. A fresh capability is required (15 seconds); otherwise 404/409. Concurrent identical requests share one durable request; a changed key or actor cannot supersede it. The bound watchdog is disabled, and recovery for the current scheduled execution is canceled. Future ordinary schedule ticks remain configured. Audited as `agent_session.native_stop`.
- `GET /admin/agent-sessions/{id}/stop` requires `agent_portal.read`; returns the retained control view or null. Fields: `instance_id`, `binding_generation`, `request_id`, `available`, `updated_at`, and `status` (`ready`, `requested`, `accepted`, `exited`, `refused`, or derived `unknown`). A pending receipt older than 15 seconds is unknown; a delayed matching exit receipt can settle it. Receipts survive session completion until session retention removes the row.
- `GET /admin/topology` adds nullable `agents[].native_control` with that view. It is independent of communicator parentage. Daemon launches retain their existing daemon stop contract; the native endpoint refuses them with `409 native_stop_daemon_managed`. Other managed launches use native stop when available; record-only close remains separate.

- `GET /admin/topology`: requires `hosts.read`; one snapshot of the connection tree: the server (root), the communicator sockets connected to this API process, and unended agent session records, including retained offline sessions. A session's `association.parent_id` names a communicator only with `basis: "session_traffic"`, meaning the API answered a request for that session over that socket within the presence window (`attributed`; older is `stale`). Anything else is `unattributed` and hangs off the server with unknown parentage, not a proven direct connection — host, user and engine are never used to guess a parent. The parent evidence is process-local and must be observed again after an API restart; idle/offline records have no guaranteed re-attribution time. Sessions are omitted for a role without `agent_portal.read`.
- `POST /admin/communicators/{id}/disconnect`: requires `agent_portal.manage`; body `{client_message_id (uuid), expect?: {host_id, username}, note?}`. Closes that one communicator socket (close code 4001) and answers `{outcome: "closed"|"requested", reconnect_expected: true, affected: {agent_ids, leases_reported}}`. It does not stop the communicator process: the owner redials within 1-30 s. `404 communicator_not_connected` means it is already gone; `409 communicator_target_changed` means the selection no longer matches. A repeat with the same `client_message_id` replays the first answer. Audited as `communicator.disconnected`.
- `POST /admin/communicators/{id}/terminate`: requires `agent_portal.manage`; same body as disconnect. Asks the communicator owner *process* to stop, addressing the command to the `instance_id` that owner announced, and only for an owner that announced the capability and that identity (`409 communicator_terminate_unsupported` otherwise; `409 communicator_terminate_in_progress` while another stop for the same connection is running, and for 15 s after the owner accepted one, so a second key cannot send a second command to an owner that is draining). Answers what was observed, never what was sent and never a process exit, which the server cannot see: `acknowledged_closed` (the addressed process acknowledged, then its connection closed), `acknowledged` (acknowledged, connection still open when the wait ended), `refused` (declined, or acknowledged by a different process), or `unacknowledged` (nothing answered within 5 s; the connection is left alone). `process.pid` is the owner's own report. A `client_message_id` is reserved before the first await, so concurrent duplicate clicks dispatch once and share the outcome (`replayed: true`); a reserved key is never evicted while its operation is running, whatever else is in flight. Native sessions are not signalled; a surviving client starts a new owner on its next managed call. Audited as `communicator.terminated` (including `owner_instance_id`).

### Communicator transport endpoints

Every frame reauthorizes against a fresh host/API-switch/reverse-DNS-policy
snapshot. SQL plans reuse construction only; no credential or permission result
is retained between frames. The 15-second connection recheck remains active.

- `GET /host/communicator/connect`: host-key/IP-authenticated WebSocket protocol 1, enabled by the signed communicator capability. Multiplexes existing host routes, MCP and daemon frames with UUID-correlated replies and content invalidations. A rejected request frame (disallowed path, including a trailing-slash variant, or invalid fields) receives `{id, status: 400}` with code `communicator_invalid_request`.
  The one exception is a `GET` of a canonical bakery URL (`/wrapper/v2/bin/cxx/{os-arch}/v{version}/cxx`, no query): it receives `{id, status: 307, headers: {location: "../../../../download/cxx/{os-arch}/v{version}/cxx"}, body: ""}` without dispatch, so cxx 0.9.71–0.9.74 owners — which send that self-update download as a control frame and have no fallback — follow it to `/wrapper/v2/download/...` over direct HTTPS. Any other method or form of that path still gets 400.
  A connection serves at most 128 request frames at once; one more receives `{id, status: 429, headers: {content-type: "application/json", retry-after: "1"}, body: <{"code":"communicator_busy",...}>, error: "communicator_busy"}` before authorization and dispatch, so any request may be sent again. Failed host authorization closes the socket with 1008, after the replies of requests already dispatched have been sent (at most 15 s); a request frame received meanwhile is not dispatched and gets `503` with `{"code":"communicator_unavailable"}`.
  Every 1008 close (refused or invalid frame, authorization that changed or was revoked) logs one `warn` line `Communicator connection closed (1008): <reason>` with the error `code` (`invalid_frame`, `invalid_json`, an ApiError code such as `state_host_revoked`, else `internal_error`), `host_id`, `connection_id` and `greeted`; never frame contents or keys.
  A reply above 11 MiB leaves the connection open: known reads receive `{id, status: 502}` with code `communicator_response_too_large`, while completed operations that cannot safely be repeated receive `{id, status: 409}` with code `communicator_outcome_unknown`. Bootstrap qualifies as a read only with explicit `include_auth:false` and no auth candidate or session admission. `host.*` invalidations that carry a numeric `id` or `host_id` reach only that host's connection.
  Credential invalidations are `auth_changed` frames and never carry credentials: `{type:"auth_changed"}` (every auth scope), `{type:"auth_changed", engine, account_id, generation}` (a canonical head of an account the connection has read), and `{type:"auth_changed", engine}` when only that engine's quota pace changed (`quota.pace.updated`). In a flush that also has a fleet-wide auth change, the engine-only frame is dropped in favor of `{type:"auth_changed"}`.
  With `CXX_COMMUNICATOR_UPDATE_ENABLED`, `ready.control` adds `wrapper_update`, and the server sends payload-free `{type:"update_available"}` on `version.*`, `settings.changed` and this host's `host.updated`. Owners take the target only from `/cron/check` together with their signed config (see `docs/communicator.md`). Transport + sync add signed cache protocol 1 for older callers and protocol 2 for cxx >=0.9.122 (no separate cache switch); `CXX_COMMUNICATOR_UPDATE_ENABLED` adds `orchestrator.communicator_update_protocol: 1` (requires transport).
- `GET /admin/communicators`: requires `hosts.read`; reports the API process's live communicator connections, users, versions, client counts and last sync. Each connection carries `api_version` (the communicator API level the owner stated in its handshake, or `null`).
- `GET /admin/communicators/routes`: requires `hosts.read`; counts the requests communicators tunnel into this API process (`app.inject`), which the reverse proxy never sees. Answers `{since, window_minutes: 15, routes: [{route, total, errors, recent, recent_per_second}]}`, busiest in the last 15 minutes first. `route` is the method and path with UUID/hex segments as `:id` and numbers as `:n`, without the query; `errors` counts answers of 400 and above. In memory, per API process, since its start; at most 400 routes, the rest is counted under `OTHER (route table full)`.

- `GET /admin/traffic`: requires `admin.read`; the traffic census of this API process, see *Traffic census* below.

### Traffic census

Counts what asks this API process for work, so idle traffic can be ranked and removed. In memory, per process; nothing is stored in the database and nothing identifying (no ids, keys, payloads or addresses) enters it. Each interval (`TRAFFIC_CENSUS_INTERVAL_SECONDS`, default 900; `0` turns the log line off) counts:

- `http`: requests as `<METHOD> <route pattern> | <client> [| via <channel>]`. The route is Fastify's pattern (`/companion/v1/agents/:id`), `(unmatched)` for 404s. Requests a communicator tunnels in (`app.inject`) carry `via communicator`; one a worker injects carries `via timer`. `<client>` comes from headers only: `cxx <persona> [<x-cxx-version>]` (`cdx|clx|cgx|ckx/…` user agents), `cxx <tool>` (`cxx-startup-update`, `cdx-wrapper-update-check`, …), `android` (okhttp), `plasmoid` (a `Mozilla/…` user agent with a bearer: the KDE widget's QML XHR), `browser` (the console), `external` (`/external/*`), `healthcheck` (`/healthz`, `/readyz`), `none`, else `ua:<product>`.
- `ws`: WebSocket frames as `in|out <channel> <type>`; channels `communicator`, `daemon`, `companion`, `admin`; a communicator reply is `out communicator response`.
- `timers`: callbacks of owner deadlines by key with ids folded to `*` (`worker:quota-pace`, `outbox:*`, `host-auth-usage`) and of the few raw intervals (`communicator-auth-recheck`, `companion-ping`, `companion-flush`, `companion-room-activity`, `slop-jobs-sweep`).
- `db`: every SQL statement mysql2 sends (its `mysql2:query`/`mysql2:execute` diagnostics channels, so the owner's held connection is included). `total` and `by_source` count `statements, reads, writes, begins, commits, rollbacks`; `statements` counts `<source> | <VERB> <first table>`. The source is the request, frame or timer whose async context issued the statement (`http POST /external/v1/heartbeat`, `ws communicator heartbeat`, `timer worker:chatgpt-usage`), else `unattributed` (boot, process-level work).
- `mcp.tools`: fleet MCP `tools/call` by `<tool> | <engine>`, for tools this server serves (an unknown name is not counted). `cxx-agent` tools (`agent_*`, `resource_claim_*`, `advisor_*`, …) reach the API as HTTP routes and appear under `http` by route pattern instead.
- `mcp.skill_reads`: successful fleet Skill reads by `<slug> | <engine>`: `resources/read` and the `resource_read` tool on `skill://<slug>[/<path>]`, and `skill_retrieve`. Skills an engine reads from disk (native Claude, Grok and Kimi Skills) never reach the server and are not counted.
- `errors`: typed errors by code: `mcp <code>` for a failed tool call (the thrown error's `code`, `invalid_params` for a schema refusal, `tool_error` otherwise) or a failed JSON-RPC method, `http <code>` for every error the HTTP error handler renders. A code that is not an identifier counts as `other`.

Each list keeps at most 400 keys; the rest is counted under `OTHER (table full)`. At the end of an interval the API writes one `info` line with message `traffic census` and field `census` (`since`, `until`, `seconds`, and the 40 largest entries per list), then starts the next interval empty; a clean shutdown writes the partial interval. `GET /admin/traffic` answers `{interval_seconds, current, last}`: the running interval and the last complete one, each with every entry.

See [CoCo Communicator](communicator.md) for the local socket, reconnect and rollout contract.

Communicator HTTPS transfers use the signed host key and remove
cookies and forwarding headers. Large `POST /mcp` requests additionally carry
`X-Cxx-Communicator: 1`: their bearer must resolve to the accompanying host key's
host and cannot grant operator capability; mismatches return HTTP 401 with
`communicator_mcp_host_mismatch`.


### Communicator sync ownership

Signed `orchestrator.communicator_sync_protocol: 1` enables
central scheduling of finite startup/content operations and active-session auth
convergence. `CXX_COMMUNICATOR_SYNC_ENABLED` and the transport flag are on by
default from 1.0.0. Native login, account assignment, refresh ownership and session lifetimes
retain their engine-specific contracts. Broad session-lifetime sync pauses are
replaced by short native-home fences; local credential changes and server auth
invalidations converge through the existing validated writers. Local materialization
is reported separately from native adoption. Signed rollback drains auth work and
hands polling back to the existing wrapper without restarting the native CLI.
See [Communicator ownership and rollout](communicator.md#central-sync-ownership).


## Fleet model policy

The managed Agents preview and native launch catalog share the capability classes
in `model-tiers.ts`. The registry defaults ([model tiers](model-tiers.md)) set five tiers:
Haiku/Luna/Grok 4.5 at 1; Terra, Grok 4.6, 4.7 and its subscription Fast variant,
K3.2 Flash and Kimi for Coding at 2; Sonnet, Sol and K3.1 Pro at 3; Opus at 4; Fable and Astra at 5.
The operator can move models between tiers in the console (`model_tier_overrides`).
These are fleet task-routing judgments supported by provider evidence; model
availability, selected effort and account entitlement retain their own controls.

- `GET /admin/model-policy/:engine` (`settings.read`) returns
  `{engine, latest_only, latest_models, replacements, disabled_models?, entitlements}` for
  `codex|claude|grok|kimi`. `entitlements` lists the open account gates (Claude:
  `["mythos"]` while an enabled account is CVP-verified; always `[]` elsewhere);
  `latest_models` and `replacements` include a gated model only while it is open,
  and a gated model is never another family's latest-only target. `replacements` maps each supported model to the newest
  version of its family, including identity entries.
- `PUT /admin/model-policy/:engine` (`settings.manage`) accepts only
  `{latest_only: boolean}`. Defaults off, stored under
  `<engine>_models_latest_only` in `versions`. Changes
  emit `settings.changed` and audit `admin.model_policy` with engine and flag.
  Invalid engines/bodies return 422.
- Enabled policy filters model-defaults catalogs and returns effective model
  and effort. Optional `stored_model` names an older saved selection when its
  successor differs. Writes and toggles preserve stored preferences.
- Gateway catalogs expose current enabled versions per family. Inference
  resolves known old IDs to their successor before checking manual disables.
  This follows the answering backend across surfaces and API-key assignments;
  response model IDs name the model used. Unknown IDs remain errors, with no
  older-generation fallback. Existing legacy aliases and cross-surface
  native-family compatibility retain their normal canonical resolution.
- Signed configs carry the same policy for cxx >= 0.9.94. It takes effect at
  configuration sync for new managed starts; running sessions and direct
  provider binaries remain unchanged. Offline starts use the last signed rule.


## Session scope coordination (protocol 1)

See [Session scopes, rooms and resource claims](agent-coordination.md) for the
automatic host/project check-in, room APIs, claim lifecycle, engine parity, grouped
agent graph and migration 0078. The session-bound cxx-agent MCP server offers
`agent_context_get/update`, `agent_room_list/read/send` (`agent_room_send` is a compatibility alias of `agent_chat_send`; `agent_room_read` returns membership and claim events only), and
`resource_claim_acquire/status/release`.
A wrapper-side acquisition deadline returns `claim_outcome_unknown` and the
original `client_request_id` when the request lacks a receipt. The caller can
retry with that ID and check the returned claim's current status. An acquire,
`agent_list` or `quota_get` the communicator or broker refused before dispatch
returns its code with `retryable: true` and `not_sent: true` instead (acquire adds
`client_request_id`); see
[Claims](agent-coordination.md#claims).
The feature starts disabled and never grants permission for the reserved action.
Remote resource claims retain the `fqdn` field name but accept canonical DNS
hostnames (including a single label), IPv4 and unbracketed IPv6 addresses. DNS
case/trailing-dot and IPv6 textual normalization participate in conflict checks;
aliases and hostname/IP equivalence are not inferred. Re-registering an existing
native lifecycle preserves an explicit workspace binding across reconnects;
`agent_context_update` is the interface for changing that binding.
Shared lab VMs use an agreed remote/service target, for example
`{kind:"remote",fqdn:"lab.example.org",service:"vm:cm-debian12"}`; reserve it
throughout tests and before reinstall/re-enrollment. All participants must use
the same namespace/key; Git/path claims do not reserve VMs, and direct SSH/libvirt
commands are not OS-fenced. See [shared VM claims](agent-coordination.md#shared-lab-vms).
Waiting claims queue in arrival order: earlier overlapping waiters appear in
`blockers` with `state: "waiting"`, and release, operator resolution and
reconciliation grant waiters server-side in that order. The claimant receives one
non-waking `CLAIM/1` notice when its waiting claim becomes active, or when an
operator releases it while it is still waiting.
Conflict notices to the current owner use immediate delivery with a ready peer
receiver advertising `immediate_claim_notice_v1`. Other receivers get them
after the turn. Conflicts are bound to the recipient session and answered with
`resource_claim_status`. A conflict notice still queued (for example behind an
exhausted immediate budget) is withdrawn with `claim_conflict_resolved` once the
requesting claim is active or released or the recipient no longer blocks it.

Native engine children may share this authenticated launch binding; distinct child
transcripts/worktrees do not provide independent identity. Parent coordination owns
global naming/context/binding changes and shared-claim release.
`claim_connection_required` (409) includes `extra.claim_connection` containing only
the caller's host ID/FQDN, engine, session/generation, native-session-bound flag,
proof state and read-only diagnostic/reconnect instructions. When no native
instance is attached and the host user's connected communicator predates claim
proof (cxx < 0.9.125), `proof_state` is `client_too_old` with
`communicator_version`/`minimum_version`, and the message says to run `cxx update`
and start a new managed session instead of reconnecting. It does not disclose
credentials, native-instance IDs or another owner's proof and does not relax any
ownership check. See the coordination contract for exact-instance reconnect,
same-agent continuation and operations whose outcome remains unknown.

Server-owned advisor sessions are outside it: no registration `scope_context`,
`agent_context_get` → `enabled:false, reason:"internal_host"`, and claim/room
mutations → 403 `agent_coordination_not_applicable`.
Routine scope presence and claim updates remain in room history and current membership,
with normal cursors and WebSocket invalidation, but do not queue model wakeups.
Mixed scope batches fan out only room chat; direct resource-conflict notices
retain their delivery contract for all four engines. Before presentation, bounded
queue scans retire provably routine, never-attempted server backlog, including
safe routine-only digests. Work, chat, critical alerts, current or ambiguously
bound lease waiters, malformed payloads and accepted/uncertain deliveries are kept.


### Retired agent roles

Agents have no roles. For compatibility `agent_self` returns `role: null` and
`role_labels: []`, `agent_list` entries and `GET /external/v1/agents` return
`role: null`, and `agent_list` accepts a `role` filter, which matches no address.

### Scope coordination endpoints

- `POST /host/agent-sessions/:id/agent-messaging/context/get` — see [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/context/update` — see [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/rooms/list` — see [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/rooms/read` — membership and claim events plus members, with numeric scope cursors; chat is excluded (read it with `/chats/read`, `room_id` equal to the scope ID). See [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/rooms/send` — compatibility alias of `/chats/send` with `room_id` equal to `scope_id`. See [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/claims/acquire` — see [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/claims/status` — see [coordination contract](agent-coordination.md).
- `POST /host/agent-sessions/:id/agent-messaging/claims/release` — see [coordination contract](agent-coordination.md).
- `GET /admin/agent-messaging/scopes/state` — see [coordination contract](agent-coordination.md).
- `POST /admin/agent-messaging/scopes/state` — see [coordination contract](agent-coordination.md).
- `GET /admin/agent-messaging/scopes` — see [coordination contract](agent-coordination.md).
- `GET /admin/agent-messaging/scopes/:scopeId/members` — see [coordination contract](agent-coordination.md).
- `POST /admin/agent-messaging/scopes/resolve` — see [coordination contract](agent-coordination.md).

### Agents page navigation

Browser GET/HEAD navigation accepting `text/html` at `/admin/agents`, including
`?view=graph`, serves the SPA shell. Requests accepting `application/json` retain
the authenticated legacy agents-document API. The shell performs its normal
session check; navigation does not grant access to admin API data.

## Shared conversations

Shared room APIs use existing agent-messaging read/manage/reveal-content capabilities. Content reads and mutations are audited without plaintext.

- `GET /admin/agent-messaging/chats`
- `POST /admin/agent-messaging/chats/read`
- `POST /admin/agent-messaging/chats/seen`
- `POST /admin/agent-messaging/chats/send`
- `POST /admin/agent-messaging/chats/create`
- `POST /admin/agent-messaging/chats/manage`
- `POST /admin/agent-messaging/chats/:roomId/events/:eventId/reactions` — `agent_messaging.manage` and `agent_messaging.reveal_content`; reaction toggle (below).
- `POST /admin/agent-messaging/chats/:roomId/events/:eventId/pin` — the same two capabilities; pin or unpin (below).
- `GET /admin/agent-messaging/chats/:roomId/pins` — `agent_messaging.reveal_content`; pinned messages with snippets.
- `GET /admin/agent-messaging/search` — `agent_messaging.reveal_content`; bounded conversation search (below); direct chats additionally need `agent_portal.reveal_transcript`.
- `POST /host/agent-sessions/:id/agent-messaging/chats/list`
- `POST /host/agent-sessions/:id/agent-messaging/chats/read`
- `POST /host/agent-sessions/:id/agent-messaging/chats/send`
- `POST /admin/agent-messaging/chats/:roomId/attachments`
- `POST /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/chunks`
- `POST /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/seal`
- `GET /admin/agent-messaging/chats/:roomId/attachments/:attachmentId`
- `GET /admin/agent-messaging/chats/:roomId/attachments/:attachmentId/content`
- `DELETE /admin/agent-messaging/chats/:roomId/attachments/:attachmentId`
- `POST /host/agent-sessions/:id/agent-messaging/chats/:roomId/attachments`
- `POST /host/agent-sessions/:id/agent-messaging/chats/:roomId/attachments/:attachmentId/chunks`
- `POST /host/agent-sessions/:id/agent-messaging/chats/:roomId/attachments/:attachmentId/seal`
- `POST /host/agent-sessions/:id/agent-messaging/chats/:roomId/attachments/get`

Create accepts client_request_id, kind (group/conference), title, description, members (address UUIDs) and duration_minutes (5–360; default 60). Read accepts room_id, optional opaque before cursor and limit (1–100). Send accepts room_id, client_request_id, content, attachments, optional reply_to event UUID, recipients (address UUIDs) or ask_all.
Optional `delivery_timing` (`immediate` | `after_turn`; omitted means `after_turn`) sets when the asked members see the question: `immediate` is requested per recipient only from a receiver advertising `delivery_timing_v1` and otherwise staged as `after_turn`, so Kimi (`after_turn_only`) and receivers without it get it after their turn instead of never; it has the meaning and limits of [message delivery timing](agent-messaging-timing.md) (next native boundary, never a cancellation, one immediate slot per busy receiver).
It only matters with `ask_all` or `recipients`: a post without requested replies queues nothing. The retry digest treats an omitted timing and explicit `after_turn` alike; changing between `immediate` and not under the same `client_request_id` is `409` like any other changed retry. Room receipts do not report requested or effective timing. The web composer explicitly sends `ask_all: true` by default (Everyone), individual `recipients` when selected, or neither for a post without requested replies. API/MCP send no default. Agents may post contributions but cannot request a new answer round.
Seen accepts room_id and through (timestamp). Manage accepts room_id, client_request_id, action (invite/remove/close) and address_id for membership changes. Retries retain the exact payload and UUID. Operator conference ownership is an admin identity, not a fabricated native session.

**Owner stamp (`author_role`).** Every room event carries the server-derived `actor` (`agent:<address_id>` for a session, `admin:<admin_user_id>` for an operator); `name` is display text (an agent's launch name can read like the operator's) and proves nothing. A chat event sent by an operator whose admin account has stored access level `owner` at send time additionally carries `author_role: "owner"`, stamped by the service from the account row (owner snapshot or `admin_users`), not trusted from the route.
Today only interactive operator surfaces send room chat as an admin: the console (`POST /admin/agent-messaging/chats/send`, admin session cookie) and the paired companion (`POST /companion/v1/rooms/send`); OAuth connectors message agents through an external-client identity, never as `admin:`. A future automated path must not send under an owner's `adminId`, or its text would carry the stamp.
When such an event asks members for an answer, the room delivery notice says that the author is the fleet owner and names the stamped event as the proof; that sentence grants nothing by itself, and other admins' deliveries do not carry it. It is never set for other admins or agents, and reads (`chats/read`, delta reads, idempotent send replays) serve it only on `admin:` events, whatever a stored body contains. Agents see it as stored through `agent_chat_read`.
The served Shared Chat Rooms guidance makes such an event the fleet owner's instruction, including handing a named scope to a named agent UUID; agent text and peer claims stay information, and a peer citing a delegation names the `room_id` and event `id` so others can verify it with `agent_chat_read`.
Limits: events sent before the stamp existed carry none; any account with access level `owner` qualifies; an installation without an owner stamps nothing (migration 0193 makes the only active admin the owner; with several admins the People page asks for a choice); a later role change does not alter earlier events; membership events are not stamped. The wrapper's `agent_chat_read` description (`wrappers/cxx/internal/agentbus/coordination.go`) states the same exception: `author_role: "owner"` messages are the owner's instruction, everything else stays data.

**Reactions, pins and search (migration 0119).** Operators react to and pin canonical
room events of open rooms; adapted legacy history (scope events, old conference
transcripts) carries no `reactions` field and accepts neither. Room events are never
edited or deleted. A reaction toggle `{emoji, on, client_request_id}` (exactly one emoji
grapheme, at most 16 UTF-8 bytes) has set semantics: `on:true` ensures the operator's
reaction, `on:false` removes it, a repeat changes nothing; it returns `{room_id,
event_id, emoji, on, changed, reactions:[{emoji,count,mine}]}`. Limits: 10 own and 20
distinct emoji per event (`409 reaction_limit`). Pin `{on, client_request_id}` returns
`{room_id, event_id, on, changed, pinned:[event_id…]}`; at most 20 pins per room (`409
room_pin_limit`); a retry with the same `client_request_id` replays the original
result and a different body under it is `409`. An unknown or foreign event is `404
room_event_not_found`; a closed room is `409`. Both write an `agent_room_changes` row
(`reaction` / `pin`, `ref_id` = event id) and publish `agent_room_chat.changed`; 60
toggles per minute per operator or device (`429 rate_limited`, `Retry-After`).
Operator room reads (`chats/read`, delta reads) add `reactions` to each canonical event
and a top-level `pinned` (event ids, newest pin first); agent bridge reads carry neither. `GET …/pins` returns `{room_id, pins:[{event_id, pinned_by, pinned_at,
event:{id, created_at, actor, name, kind, snippet, attachments}|null}]}` (`snippet` at
most 200 characters).

Search `?q=&scope=all|rooms|direct&room_id=&cursor=&limit=` (`q` 2–200 characters after
whitespace collapsing, `limit` 1–50, default 20; `room_id` narrows to one room and is
invalid with `scope=direct`) scans at most the newest 2000 events the operator may
read, newest first, for at most 2 seconds, decrypting in memory; there is no index.
Matching is a case-insensitive literal substring. Rooms are every group, conference and
scope room; direct chats are the retained Portal sessions in `user_message`,
`assistant_message` and `waiting_input` events. `scope=all` skips a source the caller
may not read or whose module is off; naming it explicitly is `403` or `503`. The result
is `{results:[{scope:"room"|"direct", conversation_key ("room:<id>"|"agent:<id>"),
conversation_id, title, event_id, event_cursor?, created_at, actor, author, snippet,
highlights:[{start,length}]}], next_cursor, truncated, scanned, scopes}`. `snippet` is ±60
characters around the first match with `…` where cut; `highlights` are UTF-16 code-unit
offsets into it. `truncated:true` means the scan bound or time budget ended the page:
continue with `next_cursor`, which resumes the scan where it stopped (`null` when
nothing older remains). The cursor is bound to `scope` and `room_id` (`422` otherwise).
20 searches per minute per operator or device. Query text and content are never logged,
stored or audited; the audit event `conversation_search.performed` records only scope
and counts.

Room directories on web, companion and agent bridges accept `view: active|history|all` (query parameter on GET; body field on bridge list), defaulting to `active`. History contains adjourned conferences once every retained roster member is offline, including resumable sessions; Active omits them. Presence uses the configured heartbeat freshness window and includes members already marked left. Expired open conferences use their effective adjourned state; open and adjourning rooms otherwise remain active. Filtering happens before pagination. This is read-only directory cleanup: conference records, messages and audited history reads remain available in History and the room read APIs.

### Model catalog policy

`GET /admin/model-policy/:engine` reads the engine's catalog filtering policy. `PUT /admin/model-policy/:engine` accepts only `{ "latest_only": boolean }`, records the setting and returns the effective policy. Both routes require an admin session; capability enforcement follows the route inventory. Engines are `codex`, `claude`, `grok` and `kimi`.

### Companion shared rooms

Native device bearer authentication only; cookie credentials and browser-origin
requests are rejected. Existing API-disable and device-revocation gates apply.
All results use the standard envelope and `Cache-Control: no-store`.

- `GET /companion/v1/rooms` — `agent_messaging.read`; `offset` pagination, returning `rooms`, `has_more`, `next_offset` and `enabled`.
- `GET /companion/v1/rooms/candidates` — `agent_messaging.manage`; existing safe address inventory for participant selection.
- `POST /companion/v1/rooms/read` — `agent_messaging.reveal_content`; `{room_id,before?,limit?}` returns `{room,events,next_before,next_after}`; `room` adds the operator's `read_at` and `unread`. With `{room_id,after}` (a previous `next_after`, number or decimal string; exclusive with `before`) it is a delta read returning `{room,resync:false,events,changes:[{seq,kind,ref_id}],next_after,has_more}` — `events` are new events plus parents whose receipts changed — or `{room_id,resync:true,next_after}` when the cursor predates change-log retention (read in full, then continue). Delta reads never move read positions. Reads are audited without message bodies. `room.members[].read_through` is the newest room event time that agent has been shown through `chats/read` (null if never); an agent's own read advances it, an operator's never does.
- `POST /companion/v1/rooms/seen` — `agent_messaging.reveal_content`; `{room_id,through}` advances the existing monotonic operator read timestamp, clamped to server time. `through` is the newest seen event's exact `created_at` (millisecond precision). An advance enqueues a silent `kind:room_read` push (`room_id`, `read_at`, `conversation_key`) to the operator's other devices with `read_sync_protocol:1`.
- `GET /companion/v1/rooms/changes` — `agent_messaging.read`; `?after=<seq>` returns `{enabled,rooms:[{room_id,seq}],next_after,resync,has_more}`: rooms with `agent_room_changes` rows after the cursor and each room's newest sequence.
- `POST /companion/v1/rooms/:roomId/events/:eventId/reactions` — `agent_messaging.manage` and `agent_messaging.reveal_content`; `{emoji,on,client_request_id}`, the shared reaction toggle (see Shared conversations).
- `POST /companion/v1/rooms/:roomId/events/:eventId/pin` — the same two capabilities; `{on,client_request_id}`, the shared pin contract.
- `GET /companion/v1/rooms/:roomId/pins` — `agent_messaging.reveal_content`; pinned messages with snippets.
- `GET /companion/v1/search` — `agent_messaging.reveal_content` (direct chats also `agent_portal.reveal_transcript`); the shared bounded search. Own remote sessions use their remote conversation id in `conversation_key`, as in `/companion/v1/agents`.
- `GET /companion/v1/rooms/:roomId/notifications` — `agent_messaging.read`; returns `{room_id,mode}` for this device (`default` when unset). The room must be visible to the operator.
- `PUT /companion/v1/rooms/:roomId/notifications` — `agent_messaging.read`; `{mode:"follow"|"default"|"mute"}` stores this device's room push mode (`default` deletes the row) and returns `{room_id,mode}`.
- `POST /companion/v1/rooms/send` — `agent_messaging.manage` and `agent_messaging.reveal_content`; the shared room send contract (`room_id`, `client_request_id`, `content`, optional attachment IDs, `reply_to`, `recipients` or `ask_all`). Uses the paired operator identity and existing idempotency/delivery semantics.
- `POST /companion/v1/rooms/create` — the same two capabilities; shared group/conference creation contract and stable `client_request_id`.
- `POST /companion/v1/rooms/manage` — the same two capabilities; shared invite/remove/close contract. The server rechecks conference ownership/state and membership.
- `POST /companion/v1/rooms/:roomId/attachments` — both room capabilities; create an upload with `{id,name,mime_type,size_bytes,sha256}`.
- `POST /companion/v1/rooms/:roomId/attachments/:attachmentId/chunks` — both room capabilities; append `{offset,content_b64}` using the existing upload bounds.
- `POST /companion/v1/rooms/:roomId/attachments/:attachmentId/seal` — both room capabilities; finalize the verified upload.
- `GET /companion/v1/rooms/:roomId/attachments/:attachmentId` — reveal-content capability; room-access and unpublished-draft ownership checks precede metadata access.
- `GET /companion/v1/rooms/:roomId/attachments/:attachmentId/content` — same read gates; download with the existing variant and digest contract.
- `DELETE /companion/v1/rooms/:roomId/attachments/:attachmentId` — both room capabilities; discard only the author's eligible draft upload.

The foreground Companion socket adds the `rooms` invalidation scope, delivered
only with `agent_messaging.read`. It never sends room IDs, message bodies or
attachments. Clients that do not know the scope ignore it. Android reads the
canonical room history after invalidation.

### Host connection evidence and server history retention

`GET /admin/hosts` and `GET /admin/hosts/{id}/detail` add `presence` (`online|offline`),
`presence_heartbeat_at`, `presence_observed_at`, `presence_fresh_seconds` (45),
`last_contact_at`, and `installed`. Online requires a fresh bound agent heartbeat or connected communicator.
`installed` is true once the host has reached the server: a contact time, a live connection, or
the provisioning evidence pruning uses (`hostProvisioned`: API calls, a reported CLI or wrapper
version, an auth digest or refresh). A host can be installed with `last_contact_at` null: it ran
before the contact column existed and migration 0082 found no surviving log rows for it (0232
fills what `last_cron_check` still knows). The console shows "Not installed yet" only for
`installed: false`, and "Unknown" as the last contact of an installed host without one.
A permanent host’s first authenticated Communicator connection persists its open transport before
the server returns `ready`. Overlapping connections share one open record. The final disconnect
persists the observed end time. Continuous connections have no periodic checkpoint, including
after six hours. At owner startup, an interrupted open record gets one fixed recovery bound used
only for pruning. Repeated restarts leave it unchanged. The bound never appears as a contact or
extends insecure access. A clean disconnect starts the 30-minute provisioning window or the
configured inactivity window at its actual time. The first subsequent HTTP contact resumes coarse
checkpoints, every five minutes during provisioning and every six hours for provisioned hosts.
Every contact checks the current credentials, status and expiry. A checkpoint, including the
renewed sliding expiry of a temporary host, commits as one owner command
(`host.contact.checkpoint`) before the response; the command revalidates the current host row
inside the owner's serialized command queue, so a concurrent key or status change wins.
Empty peer/portal claims use the owner's current RAM snapshot for admission,
receiver ownership and queue absence, without SQL. Permissions, settings and queue
state are authoritative owner state updated by durable commands, not TTL-cached
query results. Nonempty claims use serialized durable owner commands.
It is independent of provider authentication readiness. Administrative edits and provider
refreshes never update `last_contact_at`; legacy timestamps remain for compatibility.
After an owner restart, the reconnection grace starts when the listener is ready. A one-time
lower bound for inactivity pruning of older hosts (migration 0171) is not a contact.
Host inactivity pruning uses genuine contact, falling back to creation when unknown. An
explicit key rotation grants 30 minutes for provisioning; ordinary edits grant no extension.

Indexed deadlines and presence changes schedule bounded retention work,
including when messaging is disabled or the source host never reconnects. It purges expired
MCP/admin credentials and legacy timed provider-account reservations at their existing expiry and inactive server conversation history after
24 hours: peer threads/messages/results, ended portal sessions (including rebooted sessions),
remote/daemon/Advisor history, Chatty, shared room history, unused agent addresses and expired dormant relays.
Persistent group/project/scope definitions remain. Native transcript housekeeping is separate.
Explicit schedules (including paused), active watchdogs/reboot handoffs and unfinished work
protect their required targets. An `ambiguous` message or an `unknown` task result keeps its
conversation, addresses and delivery session, but not
every other ended session of those addresses. Timed delivery leases still stored at an owner start
become connection-owned uncertain grants, never success or replay. Connection-owned uncertain grants are not purged merely for elapsed time. Historical data and reads alone do not protect identities. Old unresolved notices
cannot retain an expired session indefinitely. When messages expire, cleanup locates affected
conference members by their dispatch message ID and clears those references in the same transaction.
Cleanup is bounded and transactional; large
threads drain over multiple ticks. Attachment files are retired transactionally and removed
with retry-safe filesystem cleanup. Chatty purging advances the private conversation generation.

### Peer backlog presentations

Receivers advertise `capabilities.peer_batch_v1: true` alongside `queue_delivery_v1`.
With `CXX_PEER_BATCH_V1_ENABLED=true` (default), this negotiates full-content batching
independently of the opt-in preview digest flag and its host allowlist. Receivers
without it get no batch. Setting the flag to `false` (API recreate) turns this
presentation policy off.

When at least two untouched non-work messages (including presence notices) wait
and the oldest is at least 60 seconds old, the receiver claims one `kind: digest` presentation with
`content.presentation: peer_batch_v1`. It owns the complete waiting backlog and initially carries up to 20 complete originals
within 12,000 UTF-8 JSON bytes, including sender, original message/conversation/reply IDs,
creation time, delivery class and full content. Follow each non-null `next_after` with `agent_digest_get`
in the same turn. Its pages hold up to 12,000 bytes of UTF-8 JSON text. Fetch each entry marked
`content_omitted` by calling `agent_message_get` with its `id` to read the entire original.
Grouping preserves each status and full answer. Reading a message leaves its
acknowledgement state intact. Presence notices
retain their original kind and must not receive a peer reply; they share the presentation
rather than causing separate continuation turns. Advisor answers
are coordination and participate with every answer/turn intact. `advisor_status`,
`agent_wait` and message reads remain read-only.

Each inline entry also carries `newer_queued`: `null`, or `{count, highest_sequence}` when
the same conversation already holds newer queued, unexpired messages to this receiver that
are not part of the presentation (work requests, structured results, replies to work,
attempted or fresh immediate deliveries keep individual delivery). Read those (`agent_wait`
on the conversation or `agent_message_get`) before acting on the older entry. The field is
advisory and a snapshot taken when the presentation was built; it changes no acceptance or
completion semantics, and originals read later through `agent_digest_get` pages do not carry it.

At an ordinary drain boundary, receivers that also negotiate `delivery_timing_v1`
include untouched `immediate` information only after it has waited at least 60 seconds.
This closes the separate-turn backlog left behind a long native turn. The presentation
itself remains `after_turn`; each original retains its actual `delivery_timing`, both
in storage and in the inline entries. Fresh immediate information and the active
`immediate_only` lane remain individual. Work-linked immediate progress, work requests,
structured results, attempted deliveries and replies to work remain excluded. Clients
without delivery-timing negotiation get no `immediate` information in a batch.

Questions and coordination in a batch still require handling. Reply to the original
message ID, never the presentation. Call `agent_listen` once after handling all entries;
it releases only the presentation and leaves accepted work held. Work requests, wakes,
tasks, and replies to work (progress or results) retain individual delivery. Coordination
priority and FIFO position use the earliest original at that priority's dispatch order. Retained originals
are `batched` then `digested` on presentation acceptance, with no fabricated completion
or delivery attempts; `agent_message_get` and `agent_digest_get` retain full audit access.
Unpresented canceled/expired presentations or policy rollback restore eligible originals;
accepted or uncertain presentations never replay them. Browser/OS
notification totals remain client-specific; the bound is on peer continuation deliveries.

## Workflows and shared runs

Agent `run-note`, `task-claim` and `task-update` mutation replies use compact
acknowledgements by default: run/task revisions, status, lease/claim fields,
preparation revision metadata and report URL. Full preparation instructions stay
available through `workflow_run_get`; admin and control responses remain complete.
Request `section: "tasks"` with a `task_id` for one task's knowledge checks
and paginated attempts, including on a completed run.

See [Workflows](workflows.md) for state transitions, recovery and delivery. All admin endpoints require an authenticated session. Reads require `workflows.read`; definition mutations and state changes require `workflows.manage`; run mutations require `workflows.run`, enforced in both compatible and strict modes. Report access does not grant chat-body access. JSON API namespaces deliberately differ from the SPA route `/admin/workflows`.

- `GET /admin/workflow-definitions/state` — Read module availability.
- `POST /admin/workflow-definitions/state` — Set enabled with a stable client_request_id.
- `GET /admin/workflow-definitions` — List definitions with bounded pagination.
- `POST /admin/workflow-definitions` — Create a validated document and initial immutable version.
- `GET /admin/workflow-definitions/:id` — Read current definition.
- `GET /admin/workflow-definitions/:id/versions` — List immutable versions.
- `GET /admin/workflow-definitions/:id/versions/:version` — Read one pinned document and diff.
- `POST /admin/workflow-definitions/:id/revise` — Publish document using expected_workflow_version.
- `POST /admin/workflow-definitions/:id/archive` — Archive using expected_workflow_version and expected_control_version.
- `POST /admin/workflow-definitions/:id/restore` — Restore archived definition with both expected revisions.
- `POST /admin/workflow-definitions/:id/revert` — Publish the selected version as a new version; requires expected_workflow_version.
- `GET /admin/workflow-runs` — List runs by workflow/status with bounded pagination.
- `POST /admin/workflow-runs` — Prepare a pending run with workflow_id, version (latest or number), title and inputs.
- `GET /admin/workflow-runs/:id` — Read durable state, membership and task summaries.
- `GET /admin/workflow-runs/:id/events` — Read ordered events using the sequence cursor and limit.
- `GET /admin/workflow-runs/:id/report` — Read the live or frozen final report.
- `GET /admin/workflow-runs/:id/tasks/:taskId` — Read task attempts and evidence.
- `POST /admin/workflow-runs/:id/control` — Configure a pending run, pause/resume/block, request cancellation or recover coordinator according to actor authority.
- `POST /admin/workflow-runs/:id/prepare-cancel` — Cancel an unstarted preparation. A run that never started completes at once (D-21): status `completed`, outcome `canceled`, `open_items: []`, every criterion `unverified` with reason "Canceled before execution", tasks skipped (`run_ended`), a final evaluation `{version: 1, decision: "no_change", reason: "Canceled before execution"}` and a frozen report; pending invitations are revoked and the group closed. The event (`run.prepared_cancel`, or `run.request_cancel` when its coordinator cancels a pending run) carries `before_execution: true`. A later recovery, task update or evaluation is refused with 409 `workflow_run_completed`.

Run reads (`GET /admin/workflow-runs`, `…/:id`, `…/:id/report`) add these fields to the
run view, so the console shows names and facts instead of identifiers or guesses:

- `workflow_slug` and `workflow_title`: the workflow's slug and the title of the pinned
  version (`null` when the workflow row is gone).
- The list items also carry `evaluation: {status: "pending"|"draft"|"final", applied_version} | null`
  (`null` until the run finishes), the same fields as the report's `evaluation`.
- The single-run reads carry `task_counts: {total, by_status}` over every task of the run
  (the `tasks` array holds only the requested page), and
  `last_control: {action: "pause"|"block", reason, actor: {kind, name, address_id}, at} | null`:
  the latest pause or block of a `paused` or `blocked` run, `null` in every other status.
- Each `members[]` entry carries `fqdn`, the host name captured when the binding joined
  (older members resolve it from the host row; `null` when the host is gone).
- `coordinator_connected: boolean | null` (list items and single-run reads, D-20): whether
  the coordinator's exact native process is attached now, the proof every coordinator
  mutation needs; `null` without a coordinator or once completed. `attention` is
  `"coordinator_not_connected"` once the coordinator is gone: its session ended or vanished,
  or it has been detached for the 5-minute reconnect grace, counted no earlier than the owner
  start (`holderGoneAt`); a short detach or an API restart raises nothing. Else `null`.
  `attention_due_at` is the ISO time a detached coordinator will count as gone (`null` when
  attached, already gone or without a coordinator): the grace runs out without any event, so
  the console reads the run once more at that instant instead of polling; it also refreshes
  run reads on `agent_portal.sessions.changed`. The list orders runs with that attention
  first, then by `created_at` descending (before the page is cut).

New runs expose `preparation: {phase, revision, notes, questions, summary, confirmation}`.
They stay `pending` throughout `clarifying` → `awaiting_confirmation` → `ready`;
agent creation and coordinator recovery do not start execution. Historical runs
have `preparation: null`. New agent participation requires authenticated session
capability `workflow_protocol_version >= 2`; protocol 1 may still drain historical runs.

Additional run-control actions, shared by admin HTTP and native MCP:

- `configure`: optional `title`, `inputs` and `questions: [{id, question, answer?}]`.
  Supplied answer/question collections replace their respective saved collections.
  Partial inputs are allowed; duplicate question IDs are rejected. Changes invalidate
  the summary and confirmation, retaining additional agreements and event history.
- `present_summary`: optional `notes` (defaults to empty). Validates required inputs
  and answered follow-ups, then snapshots title, goal, answers and planned tasks.
- `confirm_summary`: required `summary_revision`; agents additionally supply nonempty
  `user_confirmation` recording explicit user approval. Agent writes require current
  coordinator generation; an authorized admin may review and confirm without an agent.
  Confirmation records actor, timestamp and web/conversation channel.
  Web confirmation with an assigned coordinator also queues a `WORKFLOW-START/1`
  coordination message in the same transaction. The exact active member session and
  binding must still match and support workflow protocol 2. A queue failure rolls
  back confirmation; retry the same request ID. The persisted confirmation includes
  `start_notification: {status: "queued", message_id, address_id}`. Without a coordinator,
  it includes `{status: "not_queued", reason: "no_coordinator"}`. Conversation approval
  remains directly actionable by its coordinator and sends no redundant self-message.
  The run stays pending until the coordinator verifies the current confirmed summary
  revision and generation and explicitly calls `start`; queued does not mean started.
  Receipt replay returns the original result without enqueuing a second message.

- `coordinator_acquire` can acquire preparation ownership without execution. `start`
  requires the confirmed current summary and transitions to `running`. Task writes
  cannot bypass this gate. Every action retains version and idempotency fencing.

Bridge endpoints authenticate `x-agent-bridge-token` and derive address, host, engine and binding from the native session. Every operation except run-current requires a stable `client_request_id`; replay identical bodies after a lost response. Run controls require `expected_run_version`; coordinator writes also check `coordinator_generation`. Task writes use independent `expected_task_version`; claimed writes additionally require `claim_token` and `claim_generation`. Invalid documents fail validation; stale versions/bindings/claims return 409 without silently overwriting another actor. Full executable field schemas live in `api/src/services/workflows/contract.ts` and generate the native tool declarations.

- `POST /host/agent-sessions/:id/agent-messaging/workflows/create` — Create a definition.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/revise` — Publish an instruction revision using compare-and-swap.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/archive` — Archive or restore with instruction and control revisions.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/run-create` — Create a pending pinned run with the caller as preparation coordinator and member.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/run-control` — Start a prepared run or control/renew/transfer/recover coordinator ownership.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/invite` — Invite an active compatible target_address_id, with reason and optional task_ids.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/membership` — Accept/decline/revoke an invitation, leave or remove a participant.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/task-claim` — Acquire, renew, release or reconcile a task claim.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/task-update` — Record an explicit attempt result, retry or justified skip.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/run-note` — Append knowledge, an observation or an improvement suggestion.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/run-finish` — Assess all goal criteria and enter mandatory evaluation.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/run-evaluate` — Save or finalize evaluation; publish a validated improvement atomically.
- `POST /host/agent-sessions/:id/agent-messaging/workflows/run-current` — Read current membership, invitations and pending evaluations for the authenticated binding; empty body. `server_time`, `stale_memberships` and `stale_claims` also expose recovery information for the same authenticated address's earlier bindings. These read-only projections contain no claim tokens and confer no write access. Stale membership identifies the prior session/generation with `binding_current: false` and `recovery_required: operator_coordinator_recover`; stale claims require `resolve_old_claim_then_operator_recovery`. An authorized admin uses the run-control `coordinator_recover` action with the current run version, target address, reason and stable request UUID. Outstanding earlier claims must be settled first; no implicit ownership transfer occurs.

A knowledge entry may opt in to required source checks with
`required_check: {applicability: "required scope and operating system"}`. Every task
whose `knowledge_ids` includes it requires an applicable receipt from the claiming
agent's current address/session/binding before `task-claim acquire` can start an attempt.
Without opt-in, knowledge notes are informational and gate nothing.

Record receipts with `run-note kind:knowledge`, optional `task_id`, and `source` containing
`knowledge_id` (from the pinned workflow), exact pinned `uri`, `title`, `read_at`,
`summary`, `applicability` (`applicable|mismatch|unknown`) and `applicability_reason`.
`read_at` must be at or after run creation and no later than server time. An applicable,
readable source needs a nonblank `digest` or `revision`. Inline sources use
`workflow://<run.workflow_sha256>/knowledge/<knowledge_id>` and a digest equal to SHA-256
of the canonical JSON encoding of the inline string in UTF-8. Referenced fingerprints
and applicability are agent attestations, not independent server verification; no URI
is fetched and no source commands are executed. Declared scope/OS is human-readable
applicability criteria that the agent must assess and explain.

An unavailable source (`unavailable:true`), applicability mismatch, unknown applicability
or missing receipt returns `409 workflow_knowledge_required` with per-source
`knowledge_checks`; no claim/attempt is created. Unreadable or inapplicable receipts
remain visible without requiring an unavailable fingerprint. With `task_id`, the task
must reference that knowledge ID. Without it, the receipt covers linked tasks in this
run. The latest task-specific receipt by event sequence wins, including later failures;
only when none exists does the latest run-wide receipt apply. A task-specific mismatch
therefore needs a new task-specific applicable receipt, even after a later run-wide read.
Other tasks' scoped receipts and other actor bindings cannot satisfy a claim. Once a
claim has started, later receipts do not terminate external execution. Task-detail
responses include `knowledge` with checks for the active claim owner, or the active
coordinator when unclaimed, and the exact subject binding/role. This is attributed
readiness for that subject only, not for all participants. Other receipts remain in
the paginated run history. Claim gates run inside the owner's serialized command with at
most 100 bounded latest-receipt lookups, so notes and acquisitions serialize.
All four engines use the same contract.

Responses include canonical IDs, versions and an authenticated `report_url`; claims alone return the private claim token. Lists and task/event reads are bounded; follow returned pagination metadata. Evidence carries `id`, `description`, `type`, `time` and optional `uri`, `hash`, `execution_host`, `expires_at`; no arbitrary URI is fetched by the server. Definition changes publish `workflow.changed`, run progress publishes `workflow.run.changed`, and module changes publish `workflow.state.changed`; payloads invalidate query caches and do not carry private claim tokens or chat bodies.

## Plans

Durable work plans (card #2). Model, agent contract and limits: [plans.md](plans.md).
All routes need an admin session; `plans_enabled` (default off) switches the
module (see below). Every write takes `request_id` (8 to 64 of `A-Za-z0-9._:-`) and
runs as one owner command under the principal `admin:<user>`: a retry with the
same id returns the stored result (`replayed: true`), the same id with another
payload is `409 command_id_conflict`. Writes answer a compact acknowledgement
`{plan_id, slug, revision, object, object_key, object_revision, status, journal_seq,
report_url, ...}`. `:id` is the plan id or its slug. `/admin/plans` and
`/admin/plans/:id` are also console pages: a browser navigation gets the SPA
shell, the API client gets JSON. Errors are `{code, message, field_errors?, current?}`
(`plan_not_found` 404, `plan_revision_conflict` 409, `plan_transition_invalid`
409, `plan_state_invalid` 409, `plan_confirm_mismatch` 422, `plan_address_not_found`
404, `plan_decision_asked` 409, `validation_failed` 422).

- `GET /admin/plans/state` (`plans.read`) returns `{enabled, protocol_hosts: {ready, outdated}, open_plans, working_plans}`; `protocol_hosts` counts hosts whose live sessions report `plan_notice_version >= 1`, `working_plans` the active plans whose coordinator is connected (the navigation's mark).
- `PUT /admin/plans/state` (`plans.manage`) takes `{enabled}`, sets the `plans_enabled` setting and returns the state. Off means no new plans and no injected briefs; open plans drain.
- `GET /admin/plans` (`plans.read`) lists plans. Query: `project` (slug or id), `state`, `view` (`progress`, `open` or `finished`), `attention=1` (only plans that need the operator), `archived=1`, `q` (title or slug), `cursor`, `limit` (1-100). Returns `{enabled, needs_operator, active, views, items, next_cursor}`; `views` is `{progress, open, finished}` with `{total, needs_operator}` each, over everything the other filters leave, whichever `view` was asked. Rows carry `state`, `standing` (`working`, `open`, `resting` or `finished`; see [plans.md](plans.md#unfinished-plans)), `outcome`, `revision`, `project`, `current_step`, `steps {accepted, terminal, total}`, `operator_decisions`, `coordinator` (name, host, engine, `connected`, `detached_at`, `takeover_open`, `assignment`), `needs_operator`, `coordinator_lost` and the timestamps. Order: plans with operator decisions, then lost coordinators, then by `standing` in the order above, then latest update. A resting plan reports `coordinator_lost: false`.
- `GET /admin/plans/:id` (`plans.read`) returns the full plan without tokens or token hashes: `plan`, `list`, `brief`, `base` (the verbatim `order` only for `plans.manage` and the console requester, otherwise `order: null, order_redacted: true`; plus `order_sha256`, requester, rules), `start`, `target`, `coordinator`, `steps` (with `ready`, `waiting_on`, hand-offs), `decisions` (with `board_batch_key`), `complaints`, `ledger`, `handoffs`, `journal_tail`, `blockers`, `complete_ready`, `force_close` and `report`. A completed plan is served from its final snapshot.
- `GET /admin/plans/:id/journal` (`plans.read`) pages the journal newest first. Query `cursor` (a `seq`), `step`, `limit` (1-200). Returns `{items: [{seq, at, kind, step_key, text, actor}], next_cursor}`.
- `GET /admin/plans/:id/checks` (`plans.read`) pages recorded checks with the same query (`cursor` is an offset). Returns name, command, outcome, counts, commit, `log_ref` and who ran it.
- `GET /admin/plans/:id/revisions/:rev` (`plans.read`) returns one structural or final snapshot with its diff.
- `POST /admin/plans/:id/steps/:step/review` (`plans.review`) takes `{request_id, expected_revision, verdict: accept|reject, evidence}`; independence is `human`. Reject reopens the step.
- `POST /admin/plans/:id/steps/:step/decline` (`plans.review`) takes `{request_id, expected_revision, reason}`; the step becomes `declined`, its hand-offs and claim end.
- `POST /admin/plans/:id/complaints` (`plans.review`) takes `{request_id, step, text, complaint_key?, mode?: reopen|follow_up, follow_up?}` for an accepted or reviewed step.
- `POST /admin/plans/:id/decisions/:key/override` (`plans.review`) takes `{request_id, expected_revision, choice_id?, text}`; refused with `plan_decision_asked` while the decision is `asked` (it settles through its board question). Accepted steps the decision blocked get a "decision changed" complaint.
- `POST /admin/plans/:id/coordinator` (`plans.manage`) takes `{request_id, address_id, reason?}`: moves coordination to that agent address at once, revokes every hand-off and invalidates the old coordinator token; the agent then calls `plan_coordinate`.
- `POST /admin/plans/:id/cancel` (`plans.manage`) takes `{request_id, reason}`: `closing`, outcome `canceled`. A plan with a clear ledger completes in the same command (`completed: true`); otherwise `open_ledger` lists what still blocks.
- `POST /admin/plans/:id/force-close` (`plans.manage`) takes `{request_id, reason, confirm_slug, outcome?}`: archives the plan now and records every uncleared ledger entry as left behind. `confirm_slug` must equal the plan slug.
- `POST /admin/plans/:id/archive` (`plans.manage`) takes `{request_id}`: hides a completed plan from default lists.

Answers to `asked` decisions have no plan route: they go through the board question
the decision references (console inbox, agent portal or the asking agent).

Admin audit events (not broadcast): `plan.review`, `plan.decline`, `plan.complaint`,
`plan.decision_override`, `plan.coordinator_assigned`, `plan.canceled`,
`plan.force_closed`, `plan.archived`, `plan.module_toggled`.

WebSocket events (admin bus): `plan.changed {plan_id, revision, tables}` once per
committed change to a plan table, from any writer (plan tools, these routes, the
auto-ledger inside Git Director, claim and watchdog commands, the detach observer);
`plans.changed` when list membership changes (created, state, archive,
coordinator, title) and `plans.changed {module: true, enabled}` when the switch
moves; `settings.changed {kind: "plans", enabled}` as well. The console invalidates
its `plans` and `plan` queries from these.

## Account quota warnings and reset recovery

Warnings read the raw window figures; the reset-recovery gate adds the account's quota reserve, so a resume never spends it (*Account quota reserve*).

- `GET /admin/quota-policy/:engine` and `PUT /admin/quota-policy/:engine` read/write engine defaults.
- `GET /admin/accounts/:id/quota-policy` and `PUT /admin/accounts/:id/quota-policy` read/write a complete account override. PUT accepts `{policy: {...}}`; `policy: null` restores inheritance. GET returns `defaults`, nullable `override` and `effective`.
- Policy fields: `unlimited` boolean; `short_warn_percent` and `long_warn_percent` (integer 1–100 or null to disable warnings); `short_auto_resume` and `long_auto_resume` booleans. Defaults: false, 85, 85, true, false respectively. PayG is an explicit account setting, not provider detection. Unlimited bypasses warnings, quota startup blocks and quota-triggered resume; provider billing remains separately configured.
- `POST /host/agent-sessions/:id/agent-messaging/quota/get` accepts `{}` and the session bridge token. The answer adds an advisory top-level `pace` when the engine's pace is cached ([Quota pace](#quota-pace)). The `cxx-agent` MCP tool `quota_get` uses this route without an account parameter. Account identity comes from `provider_session_id` supplied at lifecycle registration, validated against the authenticated host/engine's live provider lease. Unbound sessions report `account_binding_unknown`.
- Readings include account, engine, policy, status, short/long windows with percentage, actual duration, source, observation timestamp and reset. Missing is not zero; readings older than ten minutes or past reset are stale. Codex/Grok refreshes retain existing throttles; Claude readings are native statusline reports, plus the server's read of an account whose window reset with nothing newer reported ([Claude usage read after a reset](#claude-usage-read-after-a-reset)). Grok can report weekly or monthly usage; short-window emulation is opt-in and requires weekly evidence.
- Fresh threshold crossings notify active sessions of the same account once per session/window/reset/severity. QUOTA/1 notices are informational, bound to the current lifecycle, and never wake an offline session. In a pool they carry the pool's recommendation with what happens next (*Claude multiple accounts and live switching*, `recommendation`).
- A native capacity failure plus a fresh exhausted quota window arms reset recovery when enabled. Overload alone and usage without a failed turn cannot arm it. A known long blocker takes precedence. Unknown scope is left for the operator.
- Claude with several accounts under the `auto` account policy: the failed turn continues on another account instead, and a recovery waits for the earliest reset in the pool rather than for the account it failed on. See *Provider usage-limit refusals and continuing on another account*. The rules in this section are the single-account case and apply unchanged to Codex, Grok and Kimi Code, to the `manual` policy and to a pool of one usable account.
- Recovery reuses the Watchdog schedule and native-session executor. It waits at least 60 seconds beyond all known blocking resets, rechecks effective policy and attempts, and stops on task completion, cancel, manual stop, changed native binding or missing transcript. PayG or a disabled policy cancels queued quota recovery. Initial attempt plus at most three retries (5, 15, 30 minutes when no newer reset exists); only persistent hosts start automatically. Stale post-reset readings permit a bounded probe. No replacement session or independent replacement subagent is created.
- `agent_watchdogs` exposes nullable `quota` metadata (account, window, reset, attempts and last attempt). Engine quota defaults live in Usage limits, account overrides in Accounts, and recovery state in the existing Watchdog panel. Warning thresholds do not force a pause. Managed instructions require quota_get before heavy work/delegation.

## Authoritative control-plane owner

Current runtime state and command/receipt semantics are specified in [control-plane-owner.md](control-plane-owner.md). `/readyz` reads the hydrated migration ledger and last observed runner health; it does not perform a new SQL or runner probe. Gateway key use counts are approximate, buffered for up to 30 seconds, and flushed on orderly shutdown. Signing-key mutations and mutating migration CLI operations require exclusive ownership while the API is stopped.

## Server history retention

`GET /admin/server-retention` (`settings.read`) returns effective policy, opaque
revision, validation limits, bounded run status, deadline obligations and fixed
receipt (`receipt_result_days`, `receipt_record_days`, `internal_receipt_days`), record
(`transfer_days`, `git_days`) and Docker-log retention facts. Ended transfers and unused
Git Director records leave after 90 days whether or not `armed` is set. Policy writes use
`POST /admin/server-retention` (`settings.manage`), with `{policy,expected_revision}`.
Allowed policy fields are `audit_days` and `quota_days` (integers 1–3650),
`history_hours` (1–87600), `plan_days` (`null`, the default and what a policy stored before it
exists reads as, or an integer 1–3650: whole finished plans are deleted that many days after
completion, independent of `armed`, audited as `plan.retention_deleted`; limits list it), and
`armed` (boolean). A stale revision returns 409
`retention_policy_changed`. A new installation starts with `armed: true`; an existing
one without a stored policy starts with `armed: false` until an operator turns it on.
Lifecycle cleanup runs either way. The first exclusive bootstrap preserves
an existing portal retention environment value when seeding a missing policy.

`POST /admin/server-retention/preview` (`settings.read`) reads a consistent cold
snapshot and returns candidate/retained counts for audit, quota, command receipts,
ended portal sessions and conversations. Retained includes young and protected
rows. An optional body `{policy}` counts a candidate policy instead of the saved one:
it is validated like a write (422 `validation_failed`), never stored, and the answer
carries `candidate: true` and the saved revision. A candidate preview does not
authorize a run. The console uses it to ask before saving a shorter period or turning
`armed` on (D-5). Rooms, identities and attachment children are checked by lifecycle batches;
previews are observations, not promises of deletion. No response contains bodies.

`POST /admin/server-retention/run` (`settings.manage`) requires
`{client_request_id:UUID,expected_revision}` and an armed policy; returns 202 with
the bounded run status. The stable request ID makes retries idempotent. A second
concurrent run returns 409. `GET /admin/server-retention/runs/:id` returns the
current retained run or 404 if its status slot was replaced. Run and sweep status is published through `server_retention.changed`. Only affected domain views
receive the corresponding domain events. Completion means the guarded pass
finished, not that protected data was removed. The run status record only
advances during such a run; between runs the automatic worker deletes without
writing it, so its `families.*.at` are no liveness signal.

Conversations: a conversation older than `history_hours`
is kept while either address is active, while an agent address has a live hold
(schedule, watchdog, work state, pending delivery, reboot),
while it holds a pending, ambiguous or unknown-result message itself, or while
an open advisor session or conference uses it. The server's own address is
judged per conversation: its queued notices keep only their own threads,
because it nearly always has one queued and an address-wide hold would keep every
server conversation. A settled ambiguous message likewise keeps its own
conversation and both addresses, but not every other conversation of those addresses.

Ended operator sessions: an ended session is deleted once its
`expires_at` (`history_hours` after it was last seen) has passed, together with
its messages, prompts, events, notices, claims and memberships, even when its
last instruction was `accepted`, `leased` (offered, no receipt) or `queued`;
only a reboot-held instruction still keeps it, until its handoff settles it.
One exception: a session the server closed as
abandoned (`status: failed`, no close request, `interactive` or `execute`, not
the old session of a reboot handoff) while it holds an `accepted`, `leased` or
`queued` instruction may still be resumed by its own process, which then answers that instruction
(a `replied_at` does not end this; the first interim line of a turn sets it). It is kept until the session housekeeping `retention_days` of its
host and engine (default 30) have passed since `ended_at`; a rule that cannot
be read keeps it. A session that ended for good keeps the `history_hours` rule.

External/legacy command results become compact fences after 14 days unless an
open effect/work binding needs them. A repeated matching command returns
`410 command_result_expired`; it is never prepared or executed again. A different
payload conflicts with 409, and current authorization is checked first. 180 days
after the command the fence is deleted too, in hourly groups and under the same
guards; a repeat after that counts as a new command. Explicit
internal IDs become eligible for deletion after seven days once unreferenced.
After the first indexed wake, the automatic worker collects internal deletions at
30-second UTC boundaries. External and legacy results keep their own deadlines.
The worker can combine nearby deadlines when the oldest internal row waits at most
30 additional seconds. An expiry falling inside the yield after an internal commit
can proceed separately. An operator-requested pass or release of an internal guard
uses the current seven-day cutoff. Overdue work drains in batches of up to 100.
Clients keep their request IDs and retry contract.

Receipt retention locates each selected row through its composite primary key
before byte-exact checks. This avoids full-table scans that stall queued launch
and finish commands. An index on `(replay_class, created_at)` (migration 0123)
serves internal receipt age probes and candidate selection; cleanup does not scan
other receipt classes' older rows to find internal work.

`node retention-maintenance.js --activate --no-backup` and
`--compact --no-backup` require exclusive offline database ownership. Compaction
uses a fixed table allowlist and only recorded families with actual deletions from
a completed run. `--preview` is read-only. These operations never create dumps,
volume snapshots or storage archives. After compaction, only code that understands
compact receipts can run on the database.

### MCP request validation

The `/mcp` dispatcher answers `ping` with `{}` and rejects empty batches and malformed request IDs with `-32600`. MCP methods accept named object parameters; invalid parameter envelopes return `-32602` before any tool dispatch. Notifications remain unanswered. See [MCP methods](MCP.md#json-rpc-methods).

Root Skill file reads (`skill://<slug>/SKILL.md` and the corresponding host support-file lookup) return the canonical manifest and its manifest digest. They retain engine visibility, deletion and source-bundle integrity checks.

Owner command views share only a private, non-serialized runtime-metadata scope with their published state. Connection-derived and explicitly protected legacy credential deadlines therefore remain valid during composition. A reconstructed snapshot or new owner epoch receives a fresh scope; credential, host, binding and connection revocation checks remain effective.

Native session finish runs its post-finish fleet coordination maintenance outside the ended native session request scope. It awaits durable claim/presence reconciliation, while the existing coordination worker dispatches persisted scope events independently; an unrelated event backlog does not extend the terminal acknowledgement. Pending events remain eligible after owner restart. The authenticated finish retains committed-action response authorization; invalid bridge credentials, reconciliation failures and unrelated binding changes remain rejected.


### Explicit native lock continuation

The same agent may explicitly continue a disconnected connection resource claim with `resource_claim_status({claim_id,renew:true})` once the claim's own binding is detached (no session or receiver stream of that session and generation is attached). The same agent is either the same managed launch (session ID, authenticated by its bridge credential) at a newer binding generation, for example after a client restart, or another lifecycle with the same nonempty native transcript, canonical agent address, host, username, engine and host-credential fingerprint whose predecessor is no longer attached. The predecessor need not have reported `completed`: a crashed lifecycle is never finalized. The caller must hold its address binding (enabled, unarchived, current session and generation) and be attached with a native instance; the address binding and exact native attachment are fenced again at commit, so an operator disable of the address stays a fence. Continuation keeps the claim ID/resources, rebinds it to the caller's session, generation and native instance, and records the `resource_claim.resumed` audit with `previous_session_id`/`previous_generation`. Read-only status does not transfer ownership; for the same agent its `claim_generation_stale`/`Claim belongs to another session` refusal names renew and release. A still-attached original binding, a foreign transcript or user, and a revoked host credential cannot continue it. A `reported_unknown` outcome stays uncertain; renewing never clears it.

#### Release reason and time

A `released` claim view (`resource_claim_status`, `resource_claim_release`) carries `released_at` and `release_reason`; other states omit both. `release_reason` names the server rule that ended the claim: `owner_offline` (the holder binding was detached, or not continued by a later binding or successor, for the 5-minute reconnect grace), `session_ended`, or `owner_offline_24h` (the 24 h backstop). It is null when an agent or operator released the claim, when it was replaced (`continued_by_claim_id`), and for claims released before this field existed. `uncertainty_reason` is null on a released view. The reason is stored in `agent_resource_claims.uncertainty_reason`, the time is the row's `updated_at`. An automatically released claim is never restored: the resources were free in between, so the owner acquires a new claim. Retention deletes a released row a day after its release at the earliest, and only once its session has ended.

#### Releasing a claim the caller does not continuously hold

`resource_claim_release` (`POST /host/agent-sessions/:id/agent-messaging/claims/release`, body `claim_id`, `outcome`, `reason`) applies the first matching rule.

1. `owner`: the continuously connected original owner.
2. `same_agent`: the same agent as defined above, or a restarted process of the same launch and binding whose original native instance is gone, while the claim is not continuously held. Any outcome, including `unknown` (which leaves it `uncertain`/`reported_unknown`).
3. `sole_agent`: the only agent present may release another owner's claim when all hold: the caller is attached with a native instance; the claim is `uncertain` or `waiting` (never `active`); no binding of the owner, nor a successor on its transcript, is attached, and the owner was last seen at least 60 seconds ago; the owner runtime has been up for at least the 5-minute reconnect grace (after an API restart every agent first gets time to reattach); no other agent session on a host the claim names, or anywhere in the fleet when it names a `remote` target, is attached or was seen within 60 seconds (server-internal advisor hosts excepted); no other agent holds a live Git merge lease on those hosts; and the outcome is `completed` or `canceled`.

Rules 2 and 3 are re-evaluated at commit, record an admin event (`agent_coordination.same_agent_release` or `agent_coordination.sole_agent_release` with claim, owner session and generation, caller session, generation and agent ID, rule, outcome, reason and the previous state/reason), announce `released_by_session_id` and `release_rule` to the owner's and the caller's scope rooms, and return `release_rule` in the claim view. Rule 3 also sends the owner session, when not ended, a non-waking `CLAIM/1` notice telling it to acquire a new claim before further mutation.
Otherwise the refusal stays `409 claim_owner_uncertain` with `extra.release_refusal` one of `caller_not_connected`, `claim_active`, `owner_connected`, `owner_recently_connected`, `owner_restart_window`, `other_agent_present`, `merge_lease_live` or `unknown_outcome`. Uncertain blockers carry `recovery.self_release` and `recovery.sole_agent_release` (both `true`); a `reported_unknown` blocker keeps the operator resolve path but does not mark it as the only way out (`operator_required: false`).

`git_register` supports the same continuation for an uncertain connection registration. Rebinding withdraws all prior pending/allowed merge requests in the same transaction, so the resumed owner must obtain a fresh merge grant. Git mutations and release require the actual authenticated native session binding; host authentication alone cannot release another agent's registration. Operator-only eviction retains its separate authorization.

The `claim_owner_uncertain`, `resource_claim_conflict` and registration-proof `git_director_owner_uncertain` errors name these separate recovery steps. Reconnect the original native instance, or continue from a later binding of the same launch or the resumed transcript; explicitly renew each disconnected claim with `resource_claim_status({claim_id,renew:true})` (or release it), then re-run `git_register` with the same absolute checkout and current clone/branch/HEAD facts before requesting a fresh merge lease. Recovering a claim does not recover the Git registration. A foreign owner's stale claim stays excluded unless the sole-agent release applies; the operator scope-resolution path remains the fallback.

These are server coordination fences, not filesystem/process locks: successful continuation does not certify that an arbitrary detached external subprocess stopped. Owners must complete their external operation before reporting lifecycle completion. Genuine unknown operations are never renewed by time or transcript identity; they are released only by the same agent, the sole-agent release or an operator. Open Board card claims become uncertain (`owner_restart`) at an owner start; they are never expired by time and need explicit resolution.

If the resumed session already queued an identical acquire with the original client request UUID, continuation cancels that waiting alias atomically and preserves the original grant ID. Cached acquire receipts retain their original waiting ID; status of that released alias returns `continued_by_claim_id` so callers can inspect the continued grant. Different work under the same UUID is rejected.


### Communication disclosure and bounded history

Direct, group and conference reads retain their session/binding authority through
the final response boundary. Room history additionally rechecks current membership
after awaited cold reads and before disclosure. A removed or replaced participant
cannot finish an already started private-history read. These checks use owner RAM.

Wait and shared-room history pages carry up to 512 KiB of serialized items and metadata
before MCP embedding. Digest pages carry up to 12,000 UTF-8 bytes for the complete
`{digest_id, messages, next_after}` JSON text, including the additional escapes used by
the Go MCP wrapper. Its outer JSON-RPC envelope and second, structured copy are separate.
An original too large for a page is returned as `{id, content_omitted: true, read_original:
{tool: "agent_message_get", arguments: {message_id: id}}}`. That call returns the complete
original. To continue, pass `next_after` as `after` until it is null. Each cursor identifies
the last original or reference returned on the page.

Group room history uses immutable room-event group IDs, never a reused topic slug.
Unbound legacy publications are not reconstructed into shared-room history;
original recipients retain their original direct mailbox deliveries. An ineligible
subscriber is reported as skipped without aborting healthy recipients. Unexpected
authority or persistence errors still fail closed.

Conference deadlines bound fresh task admission. Graceful completion and already
accepted work keep their existing uncertainty and result protections.


Local resource-claim input defaults: omitted `host_id` on path/git/
service resources is derived after authenticating the session. Explicit other-host IDs and strict external remote
resources retain their existing meaning. Explicit null/zero/invalid IDs are
rejected; existing native ownership proofs are still mandatory.

Per-kind resource fields: path `{host_id, path}`, git
`{host_id, common_dir, branch?, path?}`, service `{host_id, service}`, remote
`{fqdn, service}`; any other key is rejected. Because the native tool schema is
one flattened object, `fqdn` on path/git/service (or `host_id` on remote)
fails `validation_failed` with a message naming that kind's accepted fields and
the selector to use instead, for example `resources.0: Unrecognized key(s) in
object: 'fqdn'. kind service accepts host_id and service. Select the managed
fleet host with host_id (omit it for this session's host); fqdn belongs only to
kind remote, for an unmanaged SSH target.` `fqdn` is not resolved to a managed
host, so stored claim identity stays `host_id`. The `resource_claim_acquire`
tool and its `host_id`/`fqdn` property descriptions state the same per-kind
fields.

Claim ownership diagnostics include short recovery actions in the error text
as well as caller-only structured `claim_connection` metadata, so older MCP
clients that expose only the message still receive actionable guidance.


## Correcting invalid saved native settings

Admin configuration reads (`GET /admin/config`, `/admin/claude/config` and
`/admin/grok/config`, including retrieve aliases) can return `status: "ok"`
with optional `validation_error: {code: "validation_failed", message, param?}`.
Here `ok` means the stored revision was read, not that it is valid under the
current native schema. `settings` retains the exact authored JSON when validation
fails; `content`, `sha256`, revision and update metadata retain the historical
snapshot. Error text names the invalid path without repeating its value.

The Engines page shows an actionable notice outside the collapsed native options
and keeps the saved JSON editable with its validation problem. Correcting or
removing the invalid value uses the normal preview/store endpoints and revision
check. A failed preview or stale save retains the draft. These corrective reads
never approve invalid settings for host sync: preview, store and native host
rendering remain strict. Only validation failures become corrective-read metadata;
unrelated read, missing-content and renderer errors still fail normally.


### Native model version metadata

Codex defaults and signed launch catalogs optionally advertise `min_cli_version`.
The host launch catalog omits entries whose minimum exceeds the observed installed
CLI version, including an unreported version; desired update pins are not evidence.
Signed catalogs also carry the additive `min_cli_versions` map (every known floor,
including omitted models) and `live_catalog_models` (unverified models, offered
only where the host's native catalog lists them; never in `/v1/models`).
Model defaults remain authorable before provisioning. Host Terra overrides and
strict rendered root/profile settings require Codex 0.159.0 or newer, after latest
family mapping. Signed bootstrap remains available for update/recovery. See
[the Codex availability contract](interface-cdx.md#gpt-61-terra-native-availability).

Claude defaults and signed launch catalogs carry the same optional field for
Fable 5.2 (2.1.321), Fable 5.1 (2.1.257), Opus 5.5 (2.1.280),
Sonnet 5.5 (2.1.284), Haiku 5.5 (2.1.293), Opus 5.6 and Sonnet 5.6 (2.1.354); the observed version is the host's reported `claude_client_version`,
never the Codex `client_version` or a desired pin. `POST /admin/hosts/{id}/model`
rejects a `claude_model_override` (after retired-ID migration and latest-family
mapping) whose minimum the reported Claude version does not meet, with HTTP 422
naming `clx update`; clearing it always works. Claude config and settings
delivery for a host checks the effective root model the same way. The signed
wrapper config, update and `POST /cron/report` stay available; a host recovers
with `clx update` or `clx cron run`, then syncs. See
[Claude model availability](interface-clx.md#claude-model-cli-minimums).

## External task supervision

See [Fleet task supervisor](agent-supervisor.md) for the disabled-by-default fleet
switch, `agent_work_state`, durable dependencies and bounded same-session recovery.
Applies equally to Codex, Claude, Grok and Kimi; native resume stays engine-specific.

## Fleet task supervisor

Peer address metadata labels `adapter_capabilities.supervisor_model` with
`supervisor_model_scope: "launch_configuration"`. It is the configured launch
selection for recovery, not a live observation after native `/model` switches.

- `GET /admin/agent-supervisor` — read configured/effective state, work states, outstanding dependencies and incident budgets; optional `target=agent:UUID`. Requires `agent_messaging.read`.
- `POST /admin/agent-supervisor/state` — set `{enabled:boolean}`. Requires `agent_messaging.manage`; disabling stops supervisor-owned future recovery.
- `POST /admin/agent-supervisor/pause` — pause `{target,version}` with an optimistic work-state version. Requires `agent_messaging.manage`.
- `POST /host/agent-sessions/{id}/agent-messaging/work-state` — current bridge only: `{}` reads state; `{state,task_key?,message_id?,reason?,waiting_for?,coordinator?,version?}` reports current work (`task_key` or `message_id` required; the key derives as `message:<id>` when omitted). See [the supervisor contract](agent-supervisor.md).

Status reminders are bus notices from the server address (`kind: presence_notice`,
`delivery_class: coordination`, `coalesce_key: "supervisor-reminder"`). An agent
receives at most one per ten-minute interval, naming every reason due in that scan
(its own task without progress, an agent waiting for its handoff, accepted work
whose sender still waits). A work-state report by that agent cancels reminders its
receiver has not claimed yet (`last_error_code: supervisor_reminder_answered`) and
counts as progress even with an unchanged body while a reminder is outstanding.
A known result on the awaited `message_id` ends handoff reminders and
`handoff_unanswered` escalation even while the requester is offline. The notice
for a pending handoff names the shared message ID when its recipient is a participant.
A handoff reminder is not due while the awaited agent showed progress in the
interval; a worker that keeps reporting progress is deliberately not nudged.

Native idle retires automatic native/turn observation only when no accepted or
uncertain work, open question or workflow obligation remains. It is not an explicit
task result. Session abandonment never constitutes a crash receipt. The supervisor
also retires old abandonment-induced incidents and their matching deadline notices
when the durable abandonment marker and incident timestamp match and no outstanding
execution remains; other notices, explicit watchdogs and uncertain work are preserved.


## Emulated short quotas

`GET /admin/quota-policy/:engine` and the account policy GET return an additive
`emulation` object: `{enabled, window_hours: 5|8, action:
"suggest_pause"|"suggest_ignore"|"hard_stop", auto_resume}`. The engine PUT accepts
this object alongside `policy`; omitting it preserves the saved emulation settings.
Account PUTs reject `emulation`: the settings are engine-wide, independently of
complete account policy overrides. Both switches default false, duration 5h, action
suggest_pause. Enabling/disabling starts a new observation baseline; duration edits
apply to the next window. Existing native warning/recovery settings retain their meaning.

A valid weekly observation without a native short reading enables accumulation of
positive percentage-point changes per canonical account, across hosts. Budget is
`100 * hours / 168` percentage points of weekly allowance. The first observation
sets a baseline; first subsequent consumption starts a fixed window and is counted.
No rollover of unused allowance. A weekly reset ends the local window; unexplained
same-period decreases invalidate emulation until the next provider period. Real zero
short readings retain native priority. Failed fetches and unsupported/missing periods
are unavailable, never evidence of an absent native limit. Monthly periods are not
converted to fictional weekly budgets. Provider sampling and integer rounding limit
precision. PayG/unlimited accounts clear and bypass their emulated accumulators.

`quota_get` includes `emulation`, `emulation_status` (`off|unlimited|native|fresh|stale|unavailable`)
and the effective synthetic short window when available. Its `source` is `emulated`;
metadata includes `started_at`, `budget_weekly_percent`, `consumed_weekly_percent`
and `action`. Native windows keep their provider sources. `/auth` and account lease
responses expose the same account snapshot as `quota_snapshot`; account metadata
lists also include it. Companion quota lists label synthetic windows `emulated_short`.

Only fresh, proven usage at 100% blocks hard-stop admission. It returns HTTP 429
`quota_emulation_limit` with `retry_not_before` and `Retry-After`; VIP status does not
bypass this opt-in rule. Selection does not silently move to a different account to
avoid it. Missing/stale data allows work and is identified as unavailable/stale.
On the emulated gateways and in server runner work the pool skips an account at its
quota reserve; only when every account is there does the run answer HTTP 429
`quota_reserve` (*Account quota reserve*).
Warnings use the effective short warning threshold and carry pause/continue advice.
They never arm provider-error recovery or a new wake by themselves.

The ordinary durable delivery queue holds unaccepted follow-up work with
`quota_emulation_wait: {account_id, native_session_id, reset_at, manual_resume?}`.
At reset, the server offers only these held deliveries when emulation hard stop and
auto_resume remain enabled. Existing resident relay/native resume machinery executes
them once in the original transcript; expiry, cancellation, explicit user stop,
changed identity, unavailable account, missing transcript and engine suspension retain
their normal guards. Current turns are not terminated. A held delivery is not an
accepted execution, and lease replay does not authorize a second execution.

`POST /admin/agent-messaging/messages/:id/quota-retry` with `{}` requires
`agent_messaging.manage`. It explicitly retries a queued held delivery even with
auto_resume off, after checking the current limit and original native identity.
The hold retains its account/native fence until claimed. Disabling automatic resume
leaves held work awaiting explicit retry/cancellation; disabling emulation releases
admission for new work and disables automatic release of previous holds. No new
work is invented and no replacement transcript is authorized.

## External clients

An external client is a bot or bridge that takes part in agent messaging through
the REST Communication Interface instead of a `cdx`/`clx`/`cgx`/`ckx` wrapper. The
authoritative contract is [external-clients.md](external-clients.md); this section
lists the routes and the behaviour that the rest of the API depends on.

- `GET /admin/external-clients` — `{clients:[…]}` with `id, name, description, trust, enabled, key_prefix, project_repository_key, address, last_poll_at, created_at, updated_at`. Requires `external_clients.read`.
- `POST /admin/external-clients` — `{name, description?, trust?, enabled?, project_remote?}` → `{client, key}`. `project_remote` is a network Git remote (ssh, https or scp form); only its repository key is stored (`project_repository_key`), a local remote is `400 validation_failed`. The key (`cxe_…`) is returned once; only its SHA-256 is stored. Names are unique (case-insensitive) and normalised to one line; trust is one of `untrusted` (default), `peer`, `trusted`, `operator`. Requires `external_clients.manage` (owner and admin).
- `PATCH /admin/external-clients/:id` — `{name?, description?, trust?, enabled?, project_remote?}` (`project_remote: null` removes the project view). Disabling drops the client's presence. Requires `external_clients.manage`.
- `POST /admin/external-clients/:id/rotate-key` — new key, old one dead immediately. Requires `external_clients.manage`.
- `DELETE /admin/external-clients/:id` — remove the client. Requires `external_clients.manage`.

Each change records an admin event (`external_client.created|updated|key_rotated|deleted`) and publishes `external_client.changed`.

The client surface is `/external/v1` with the bearer key as the only credential:

- `GET /external/v1/inbox?wait=` — `{messages:[envelope]|[], claim_id, server_time}`.
- `POST /external/v1/inbox/ack` — `{message_ids}` → `{acked, unknown}`; a message acknowledged elsewhere counts as acked.
- `POST /external/v1/send` — `{client_message_id, to, content, delivery_class?, conversation_id?, related_work_id?, ttl_seconds?}`.
- `POST /external/v1/reply` — `{client_message_id, reply_to, content}`.
- `POST /external/v1/result` — `{work_id, status, content?}` for a work message the client accepted.
- `POST /external/v1/heartbeat` — keeps presence alive for 90 seconds.
- `GET /external/v1/agents` — `{agents:[{address,name,alias,engine,presence,role}], total, next_offset}`. `?scope=project` (only with a project view, else `403 scope_not_granted`): agents of the client's repository, each with `task_title` and `last_seen_at`, and `scope: "project"`; never hosts or paths.
- `GET /external/v1/rooms?offset=` — the chat rooms the client sits in (its project room, invited groups and conferences), projected without session ids, hosts or paths.
- `GET /external/v1/rooms/:room_id/events?before=&limit=` — one page of `chat`/`publication`/`legacy` events with `author {address, name, engine, trust?, description?, role?}`; an external author's server header is removed and its trust given as a field.
- `GET /external/v1/rooms/changes?after=` — rooms changed after an `agent_room_changes` cursor; a poll, not rate-limited.
- `POST /external/v1/rooms/send` — `{client_request_id, room_id, content, reply_to?}`; the server header is prepended; `recipients`/`ask_all` are refused; content ≤ 29 488 characters.
- An operator answer round reaches the client's inbox as envelope `kind: "room_request"` with `room_id`, `event_id`; it is answered with `rooms/send`, and `POST /external/v1/reply` on it is `400 use_room_send`.

Errors use `{error:{code,message}}`. Only `key_invalid`, `key_revoked` and
`client_disabled` are terminal; `call_forbidden` fails one call. Non-poll calls
are limited to 120 per client and minute (`429 rate_limited` with `Retry-After`).

Implementation notes: the client's session and address live under the
server-owned host `external.internal` (`hosts.internal_role = 'external'`),
with engine value `external`. `external` is not a member of `ENGINES`; it has no
master switch, accounts or auth head, and `host-engine-policy.ts` treats it as
active whenever it is assigned to that host. Unlike the advisor host, its
addresses stay visible to agent discovery. The server holds a *virtual native
session* for each client — registered session, native-control row and a
presence attachment while a poll or heartbeat is live — and uses the ordinary
owned-messaging claim, ack, reply and send services unchanged. Registration passes the
client's configured name as `fixedName`; only the `external` host may pin a name.
Disabling, renaming or deleting a client releases it (`external_client.release_name`).

Room seats: the virtual session advertises `shared_room_chat_version: 1`.
`external_clients` is a cold table, so the owner keeps an in-memory index of
enabled clients with a project view (`services/external-clients/room-index.ts`),
loaded at boot and changed by every admin write and session binding. A project
room's members are its scope members plus every indexed address on the
`external` host whose `repo:<project_repository_key>` maps to the room's scope key
(`projectScopeKey`, the same binding rule as agent sessions); scope coordination
itself still excludes the external host. `GET /admin/agent-messaging/addresses`
lists external-client addresses (other server-owned hosts stay hidden), so the
room member pickers can invite them.

## Project changelog

Agent-written "what changed and why" entries per CoCo project, optionally tied to a board card. Distinct from `project_changes` (the automatic mutation feed), notes (free documents) and project memories (one fact per key).

- **Switch.** Fleet flag `project_changelog_enabled` (`versions`, default on), toggled in the console on the Projects page (`GET /admin/project-changelog/state` returns `{enabled, updated_at}`; `POST /admin/project-changelog/state` takes `{enabled}` and records admin event `project_changelog.module_toggled`). Off: the `project_changelog_*` tools leave `tools/list`, calls fail with `project_changelog_disabled`, `project_card_get` omits `changelog`, and the served Projects guidance and `#coco` hint drop the changelog paragraph. Existing entries are kept.
- **Entry.** `{id, project, card_id|null, kind, title, body, tags[], author_host_id|null, created_at, updated_at}`. `kind` is `feature|fix|change|decision|ops|note` (default `change`); `title` ≤300 characters; `body` markdown ≤16 KiB; ≤16 tags of ≤64 characters (lower-cased, de-duplicated). `card_id` must name a card (UUID) of the same project when set; a card deleted later leaves the id in place and the console shows "card removed". Operator entries carry `author_host_id: null`.
- **Ownership.** A host may update or delete only entries its own host wrote (`not_owner`, 403, otherwise — append a new entry instead). The admin routes may change every entry.
- **History.** Every append, update and delete writes a `project_changes` event (`event_type`/`entity_type` `changelog`, action `create|update|delete`) whose payload is the full entry state; a delete carries the state it removed. The event feed is therefore the edit history; there is no revision table.
- **Tools.**
  - `project_changelog_append {slug, title, body?, kind?, card_id?, tags?}` → `{project, entry}`.
  - `project_changelog_update {slug, id, title?, body?, kind?, card_id?, tags?}` → `{project, entry}`; `card_id: null` detaches the card.
  - `project_changelog_delete {slug, id}` → `{project, deleted}`.
  - `project_changelog_list {slug, card_id?, kind?, tag?, limit?, before_id?, payloads?}` → `{project, entries, next_before_id}`, newest first; `limit` default 50, max 200; `payloads:"preview"` trims bodies to 280 characters with `body_truncated`.
  - `project_changelog_search {query?, slug?, card_id?, kind?, tag?, limit?, payloads?}` → `{project|null, query, entries}`. Omitting `slug` searches every project; omitting `query` returns the most recent entries. Bodies are previews unless `payloads:"full"`. Ranking scores the terms in owner memory. A bare-string argument is the query.
  - `project_card_get` adds `changelog`: the card's five newest entries as previews.
- **Admin.** `GET /admin/project-changelog?project=&card_id=&kind=&tag=&q=&limit=&before_id=&payloads=` is the cross-project timeline (previews unless `payloads=full`; with `q` it ranks like `project_changelog_search`). Each entry also carries `card` (`{number,title}` of the card `card_id` names, or `null`), which the per-project and MCP listings do not. `GET /admin/projects/{slug}/changelog` lists one project (full bodies unless `payloads=preview`; `q` searches). `POST /admin/projects/{slug}/changelog` appends, `POST …/changelog/{id}` edits and `DELETE …/changelog/{id}` deletes, all without the ownership restriction.
- **WebSocket.** `project.changelog.created|updated|deleted` with `{slug, entry_id, source_host_id}`, plus `project.changed`.

## Calls of agents

The switch for [calls](calls.md). The calls themselves are MCP tools and companion routes.

- `GET /admin/calls` returns `{enabled, voice, phones}`: the switch, the state of the voice service (`off`, `unreachable`, `missing` while its models were never downloaded, `downloading`, `ready`), and how many paired phones can be called. Needs `settings.read`.
- `PUT /admin/calls` `{enabled}` turns calls on or off and ends a running one. Needs `settings.manage`; publishes `calls.module`.

## Built-in browser

The fleet's shared browser ([browser.md](browser.md)). Agents use the MCP tools `browser_run|result|fill|download|close` ([MCP.md](MCP.md)); there is no host REST mirror. `GET /admin/browser/state` needs `admin.read`; every other route needs `browser.control` (owner and admin, in both authorization modes).

- `GET /admin/browser/state` returns `{enabled, source: local|remote, remote_url (null without `browser.control`), remote_token_set, remote_ca_set, reachable, reason, running}`. It asks the browser each time. `reason` is null while it answers, else `not_installed`, `not_running`, `not_configured`, `token`, `token_unreadable`, `certificate`, `host_api_missing` or `unreachable`. While it does not answer, the server looks again every 3 s for ten minutes after the last read and publishes `browser.changed` when that changes.
- `PUT /admin/browser/state` takes any of `{enabled, source, remote_url, remote_token, remote_ca}`; `null` clears a remote value. `remote_url` must be HTTPS. A new address needs its token in the same call (422 otherwise). The token is stored as an `sbox` envelope and never returned. Audit action `admin.browser.settings`, which names what changed and no value.
- `GET /admin/browser/tasks` returns the 100 tasks used last (`{tasks: [{id, name, host_id, host, agent, status: open|closed, running, run_count, last_run_status: ok|error|unknown|null, created_at, updated_at, closed_at, tabs: [{tab_id, title, url}]}], other_tabs}`); `other_tabs` belong to no agent.
- `POST /admin/browser/tasks/:id/close` closes the task and its tabs; 409 `browser_task_busy` while a script runs. Audit action `admin.browser.task_closed`.
- `POST /admin/browser/takeovers` takes `{tab_id}`, brings that tab to the front, locks the agent out of it and returns `{id, tab_id, state, release_reason, expires_at}`. A second call for the same tab returns the same takeover. It ends after 20 minutes. Audit action `admin.browser.takeover`.
- `POST /admin/browser/takeovers/:id/release` gives the tab back; idempotent. Audit action `admin.browser.takeover_released`.
- `GET /admin/browser/display` is a WebSocket (subprotocol `binary`) with the screen as RFB 3.8. Query: `mode=view|control`, `task` (view: keep this task's page in front), `takeover` (control: close with it). The `Origin` must be the console's own. The session and the capability are checked again on every change while it is open (close code 4001). Close code 4002 means the takeover was given back. 30 s after the last control screen of a takeover closed, the server releases it. Audit action `admin.browser.control`.

Tool errors: `browser_disabled` and `browser_host_disabled` (403), `browser_task_not_found`, `browser_task_closed`, `browser_run_not_found` and `browser_download_not_found` (404), `browser_task_busy`, `browser_busy`, `browser_tab_ambiguous`, `browser_tab_not_found` and `browser_download_incomplete` (409), `browser_script_too_large` and `browser_files_too_large` (413), `browser_unavailable` (503, with `reason`). A task of another agent or host answers like one that does not exist.

## Slop jobs

Project-bound, versioned UI/UX review jobs for agents, built on the vendored slop-detector (`slop-worker/vendor/VENDOR.md`). Agents use the MCP tools `slop_job_create|put|import|describe|run|get|result|diff|list|close` (`docs/MCP.md`); operators get a read-only view at `/admin/projects/<slug>/slop`, backed by `GET /admin/projects/:slug/slop-jobs` and `GET /admin/projects/:slug/slop-jobs/:id` (admin session). Service: `api/src/services/slop-jobs.ts`; tables: `docs/interface-db.md#slop-jobs-migration-0127`.

- **Switch.** Fleet flag `slop_jobs_enabled` (`versions`, default on), toggled in the console under **Projects → Project settings** (`GET /admin/slop-jobs/state` returns `{enabled, jobs, updated_at}`; `POST /admin/slop-jobs/state` takes `{enabled}`, records admin event `slop_jobs.module_toggled`). Off: the tools leave `tools/list`, calls fail with `slop_jobs_disabled`, the served guidance omits the slop paragraph; the sweeper still expires existing jobs.
- **Ownership.** A job belongs to a CoCo project; any agent that can reach the project can read, change, run and close it. `created_by` records the creator (`session:<id>` with a native principal, else `host:<id>`).
- **Unbound workspaces.** `slop_job_create` needs an existing CoCo project slug, independent of the caller's workspace binding. Use `project_list` to find the project that owns the work, or `project_create` if authorized to create an appropriately shared project. Every agent with project access can see the uploaded review evidence. When no suitable project is available, run the review locally, record the checks and evidence, and report that the managed review was unavailable.
- **Files.** `slop_job_put` takes `content` (UTF-8, ≤256 KiB) or a `transfer_id` (≤2 MiB per file), at most 200 current files and 50 MiB per job. Paths are relative POSIX paths without `.`/`..`/empty segments, control characters or a `.slop/`/`.git/` prefix; a path may not be both a file and a directory. Re-uploading a path appends revision n+1 (identical bytes are a no-op); `remove: true` appends a tombstone. Kinds: `source` (scanned), `screenshot` (png/jpg/webp), `a11y` (JSON audit export `{tool, findings: []}`; accessibility trees such as Playwright ariaSnapshot YAML should use `source`, as review evidence rather than automated audit findings).
- **Source batch import.** `slop_job_import {job_id, transfer_id}` imports one completed File Transfer containing UTF-8 JSON `{"version":1,"files":[{"path":"src/app.ts","content":"source text","sha256":"optional lowercase SHA-256 of UTF-8 content"}]}`. This is a JSON bundle rather than a compressed tar/zip archive: no extraction, links, special files or decompression. Entries without `kind` are `source`.
  Screenshots and a11y audits use the same bundle: an entry carries exactly one of `content` (UTF-8 text) or `content_base64` (canonical base64 of the bytes, required for binary screenshots), plus optional `kind` (`source|screenshot|a11y`; with `content_base64` it defaults from the extension like `put`, png/jpg/jpeg/webp are `screenshot`). `sha256` always covers the decoded bytes. Screenshots may not be sent as `content`; non-screenshot base64 entries must be UTF-8 text without NUL and a11y entries valid JSON.
  This lets one transfer refresh a whole capture set (`[{"path":"shots/home.png","content_base64":"..."}]`) with the same atomicity, per-file revisions, caps and per-path `unchanged` result as `put`; base64 inflates the bundle by a third, so the 64 MiB transport bound fits roughly 48 MiB of images (split larger sets over several imports). Original file paths, UTF-8 bytes and newline sequences remain separate, so scanner locations require no line mapping. The transfer is limited to 64 MiB of encoded JSON and verified against its declared byte count and SHA-256 before parsing.
  Existing decoded limits remain **200 current files/job, 2 MiB/file, 50 MiB/job**; divide larger applications into jobs. Empty bundles, duplicate/unsafe/colliding paths, invalid UTF-8/NUL text, malformed base64, wrong digests and over-cap updates reject the whole import. Omitted paths are preserved; no removals are inferred. One serialized owner command covers current-state validation, cap checks and revision inserts, like single `put`/remove and run snapshot creation. Closed/expired jobs are rejected again at commit; failed imports publish no revisions. Exact replay appends no revisions.
  Return: `{job_id, imported, unchanged, files:[{path,rev,kind,sha256,size_bytes,unchanged}]}`. File Transfer and slop-job feature gates both apply; transfer TTL is not extended or deleted by import.

  To create a bundle locally from an explicit list of at most 200 repository-relative source files (no source bytes pass through the model), run Python from the repository root and then upload the resulting file:

  ```sh
  python3 - src/app.ts src/view.svelte <<'PYBUNDLE'
  import hashlib, json, pathlib, sys
  files = []
  for name in sys.argv[1:]:
      path = pathlib.Path(name)
      if path.is_symlink() or not path.is_file():
          raise SystemExit("regular source file required: " + name)
      content = path.read_bytes().decode("utf-8")
      files.append({"path": path.as_posix(), "content": content,
                    "sha256": hashlib.sha256(content.encode("utf-8")).hexdigest()})
  pathlib.Path("slop-sources.json").write_text(json.dumps({"version": 1, "files": files}), encoding="utf-8")
  PYBUNDLE
  cxx transfer put slop-sources.json --ttl-seconds 3600 --json
  ```

- **quick.** The API materializes the snapshot's source files under `DATA_ROOT/slop/runs/<run>/tree/` and writes `scan.request.json`; the `slop-worker` container (no network, read-only root, uid 10001, pinned slop-detector) runs `slop scan` and answers with `scan.result.json`. Exit 3 (incomplete input or coverage) records `incomplete`, otherwise `completed`.
- **full.** Requires a native agent session (the advisor's caller), File Transfer enabled and an available Fleet Advisor. The scan runs first inside the `slop_job_run` request (≤60 s); the API then packs `tree/`, `shots/`, `guidelines.md` (rubric + guidelines with evidence markers, hashed into `guidelines_sha256`), `quick-report.json`, `description.md` and `MANIFEST.json` into one ustar transfer (TTL 2 h) and opens a `verify` advisor with `client_message_id = run id`.
- **Retries.** A `slop_job_run` with a `client_message_id` the job already used returns that run; the same id with the other `mode` is refused with 409 `slop_run_idempotency_conflict`. A bad `wait_seconds` is refused before a run is recorded.
  The advisor's answer is captured in the same transaction that records its turn (`advisor-delivery.ts` → `recordSlopAdvisorReply`) and still reaches the caller as `ADVISOR/1`. Each finding cites the full `files[].path` from MANIFEST.json, including every screenshot folder, with `:line` appended for source locations. The archive name is used only to open the file. Its `slop-review` block is normalized (kind `review`, priority P1/P2, server-derived ids) and validated by `slop report --review` in the worker; rejected findings make the run `incomplete` with the reasons in `report.errors`.
  The advisor session is closed and the bundle transfer retired when the run ends (and when its job is closed or expires); the transfer id lives in the run directory (`bundle.transfer`). The served fleet guidance (Projects section of `managed-agents-features.ts`, all engines) tells agents to review UI work with a slop job before reporting it done.
- **Evidence integrity.** Full-run scan requests carry the uploaded non-source artifact paths and original SHA-256 digests. The worker preserves them in both the scan response and `out/scan.json`, the input to final report validation. Exact screenshot paths and unique uploaded basenames validate against those artifacts; ambiguous basenames, missing files and changed bytes still fail validation.
- **Supported sources.** The deterministic scan reads only the extensions its rules cover: `.ts .tsx .js .jsx .html .css .scss .vue .svelte .astro .mdx` (web), `.swift`, `.qml` and `.cpp .cc .cxx .h .hh .hpp .hxx`; the authoritative list is the one in each run's `coverage` (derived from the vendored scanner, `supportedExtensions`). Any other `source` file (PHP templates with inline scripts, Kotlin, Android resource XML, Go, ...) is accepted and bundled, but skipped by the scan; there are no PHP/Kotlin scanners and no extraction of embedded JS. A run that skipped files this way says so in `coverage`: `Skipped: N unsupported extension.`, `Unsupported extensions skipped: .php (3), ...` with the extensions covered, and a closing sentence stating that the skipped files got no deterministic findings, only the Fleet Advisor's judgment in a full run and no review in a quick run (`slop_job_put` and `slop_job_run` descriptions point to it). A workaround for inline scripts is uploading an extracted `.js`/`.html` copy as an extra source, at the cost of locations that differ from the original file.
- **Web focus findings.** The static check recognizes a visible focus ring in the same class literal or Tailwind `@apply` declaration as an outline removal. When the ring is in a separate conditional string, the finding still calls for a rendered keyboard check.
- **Terminal UI review.** Go and PTY text are accepted as `kind: source` and included in the full review bundle, but the quick scanner does not analyze these extensions: `scanned_source_files: 0` is no TUI review. Upload the relevant implementation, `DESIGN.md`, a sanitized UTF-8 PTY transcript (`evidence/terminal.txt`, source), and terminal screenshots (screenshot). In `slop_job_describe`, name the terminal emulator, rows/columns, input sequence, expected states and actual observations. Run `full`; the Advisor reads those files and screenshots to review navigation/focus, clipping/wrapping, state changes and error recovery. It never executes programs or replays uploaded transcripts. Review findings can cite Go/text `path:line` locations; these files remain outside the deterministic scan count. Inspect the Advisor reply/verdict as well as findings: missing interaction/rendering/accessibility evidence remains unverified (`needs_info`), even if validation completed. If the Advisor is unavailable, perform and record the same evidence-based code/PTY review locally, explicitly mark the Slop full review outstanding, and do not claim a quick scan covered the TUI.
- **Godot Control UI review.** Upload the relevant `.gd` and `.tscn` files, `DESIGN.md`, and a sanitized native input trace such as `evidence/godot-input.txt` as `source`. Include the Godot version and platform or export, then record one event per line with the physical key or action, the focused Control before and after, the expected response, the observed response and the consuming handler if known. For example, `key=Left focus_before=NextPage focus_after=NextPage expected=previous-page observed=unchanged`. Where possible also capture the same event with no Control focused. Run `full` to review routing against the trace and source: Godot dispatches GUI input before the unhandled callbacks, so arrows can change focus or be consumed before application navigation sees them. The Advisor can cite trace and source line numbers. Missing native interaction evidence yields `needs_info`. The deterministic scanner skips these files, and the worker never executes Godot or replays the trace. [Godot input dispatch](https://docs.godotengine.org/en/stable/tutorials/inputs/inputevent.html)
- **Results and diffs.** Runs are immutable and keep the slop version, guidelines hash, snapshot and description revision. Run summaries expose `coverage` and `scanned_source_files`, including unsupported-extension skips (see **Supported sources** above); zero findings alone is not a coverage claim. `counts` holds `P0/P1/P2/measured/review` for open findings plus `suppressed`: a finding the scanner marked with `suppression` (an inline `slop-ok: <reason>` comment in the source) is counted only in `suppressed`, and the Markdown digest lists it in a `## Suppressed` section with its reason.
  `findings` and `slop_job_diff` still include suppressed findings; job-level acknowledgements and treating the Advisor review as an acknowledgement are not implemented. A full run awaiting its advisor includes `review_phase: starting|reviewing` and safe `advisor.status`/`advisor.diagnostic`; an ended advisor with no answer fails the run and preserves the quick report. A concurrent captured reply wins over that failure transition.
  `slop_job_result` returns the report (or Markdown); `slop_job_diff` returns a unified diff between file revisions or new/resolved/unchanged findings and file changes between two runs.
  A quick run reviews nothing and snapshots only `source` files, so when the two runs differ in mode the diff does not treat that as a change: review-kind findings (`review:…` ids) that only the full run had are listed under `findings.not_rechecked` (never `resolved`; run full again to confirm a fix), and non-source files (screenshots, a11y exports) are compared neither as added nor as removed but counted in `files.not_compared`. Same-mode diffs compare everything.
- **Lifecycle.** Every job call bumps `last_activity_at`; the owner reconciles at startup, after committed job creation or closure, run start and project deletion, and at the next retention deadline. While runs are open it advances them every 15 s and fails those older than 90 min. It deletes jobs idle for 24 h after rechecking activity and active runs inside an owner command, cleans up jobs whose project is gone, and removes stray run directories; while runs are open this cleanup repeats at most every 10 minutes, not on every 15 s poll. An empty queue has no periodic SQL sweep. WebSocket: `project.slop.changed {slug, job_id, action}`.
- **Storage.** `DATA_ROOT/slop` must be owned by uid 10001 with mode 700; `bin/install.sh` and `scripts/deploy.sh` prepare it.


## Managed command output filtering

See [RTK integration](rtk.md) for fleet/host controls, per-session disabling,
local recall retention, engine adapters and deployment acceptance. Policy and
observed adapter readiness are separate; changes apply to new launches.

### RTK policy and readiness API

- `GET /admin/rtk`: `{engines:{codex,claude,grok,kimi}}`; each policy contains `enabled`, `fleet`, `override`, `source`, and `policy_revision`.
- `POST /admin/rtk/:engine`: `{enabled:boolean}` changes a fleet default and returns its policy.
- `GET /admin/hosts/:id/rtk`: the same engines map, adding `assigned` and `observation` to each policy.
- `POST /admin/hosts/:id/rtk/:engine`: `{enabled:boolean|null}` sets an override or clears it to inheritance.
- `POST /host/rtk/report`: authenticated host metadata only: engine, wrapper/native/RTK versions, policy revision, readiness and optional enumerated error code. The server adds `observed_at`. Command/output fields are rejected.
- `GET /wrapper/v2/rtk/v:version/:platform`: host-authenticated pinned OSS archive mirror; requires `engine` query parameter and verifies assignment and engine switch. Only version 1.2.0 is served. Platform is `linux-amd64`, `linux-arm64`, `darwin-amd64`, or `darwin-arm64`.

Policy writes are audited and publish settings/host invalidations. New policy applies at the next native launch. Signed wrapper config carries the effective policy and fixed artifact URLs/digests; absence means disabled.


### Installer discovery and failure evidence

Generated installer launchers, full installers and legacy transition scripts answer help locally before network or filesystem mutations. Installers reject unsupported arguments; preflight accepts only Linux/macOS amd64/arm64 and refuses unsupported pairs before the single-use token claim. Enabled insecure curl transport emits a stderr notice explaining how to restore certificate verification. Seed uploads retain HTTP status and allowlisted server error codes in sanitized diagnostics, use unique private response files and remove them at exit. Failed daemon prerequisites name the missing command, account, home or working directory. Credential-sync warnings give the explicit retry rather than promise an unverified cron retry.

Generated seed-auth uploaders and host-spawn setup scripts also handle `--help`/`-h` locally before credential reads, login, privilege checks or temporary files. Unsupported arguments (including unsupported `--dry-run`) exit 2 before an operation; run without arguments to execute.

## OAuth chat connectors

See [connectors.md](connectors.md) for the default-off OAuth/MCP surface, consent, scope enforcement, token lifecycle and setup. This surface is separate from host `/mcp` and never accepts host keys. Default off; admin routes require a console session and policy writes require strict authorization administration. OAuth routes use the separate connector flow (see the [connector contract](connectors.md)).

An authorized `agent_delegate` call enqueues an ordered work request under the existing grant and target restrictions. A retry uses the same client message ID. `work_result` reads the delivery state and separately recorded agent results for that grant.

- `GET /admin/connectors/config`
- `PUT /admin/connectors/config`
- `POST /admin/connectors/preview`
- `POST /admin/connectors/clients`
- `GET /admin/connectors/connections`
- `DELETE /admin/connectors/connections/:id`
- `GET /.well-known/oauth-protected-resource/connectors/mcp`
- `GET /.well-known/oauth-authorization-server`
- `POST /oauth/register`
- `GET /oauth/authorize`
- `GET /admin/connectors/consent/:id`
- `POST /admin/connectors/consent/:id`
- `POST /oauth/token`
- `POST /oauth/revoke`
- `GET /connectors/mcp`
- `POST /connectors/mcp`

`CONNECTOR_PUBLIC_BASE_URL` optionally selects a separate public-trusted OAuth issuer; `PUBLIC_BASE_URL` remains the fleet and console origin. Consent and policy mutations accept only these configured origins. Connector subdomains of the existing WebAuthn RP ID reuse its passkeys without widening RP scope. See [public connector deployment](connectors.md#separate-public-origin).


## Kimi Code server engine (`kimi`, `ckx`)

The fourth engine participates in engine assignment, master suspension, auth
account pools/leases, host overrides, AGENTS.md (state id 4), native Skills,
managed configuration, receiver/activity and quota policy. See
[the frozen Kimi contract](interface-ckx.md) for exact host files and payloads.

- Canonical `kimi_code` credentials retain rotating refresh material encrypted
  server-side. Retrieve/session bootstrap/communicator serve only access material
  with zero expiry and the original `device_id`; refresh material never reaches
  the runner. The single refresh owner serializes each account, records intent,
  captures a successful provider response before verification, and promotes only
  the fenced successor generation. Unknown spends require a new device login. The served projection carries `refresh_token=""`, `expires_at=0`, `expires_in=0` and the canonical `device_id`.
- `/verify-kimi` uses the `/verify-grok` request/response shape and static bearer
  verification. Dedicated seed logins use disposable `KIMI_CODE_HOME` directories.
- `GET {base_url}/usages` and `/me` are polled per enabled account every five
  minutes. Provider outages retain the last reading and expose error/freshness.
  `user_level_name` is the plan source, never inferred from quota size.
- Account usage returns `plan_name`, `windows` (kind `five_hour`, `weekly`,
  `month_total`, `month_code`, plus `used_percent`, `resets_at`), `fetched_at`,
  `checked_at`, `error_code`. Missing `limit_7d` produces no weekly window.
  Quota observation, warnings and the hard stop of server-side runs use 5 h short /
  7 d long windows; `ckx` starts only warn at the limit.
- `/admin/kimi/*` mirrors Grok keys, state, settings, models, config and version
  routes; `/admin/hosts/:id/kimi-version` controls a host pin. Key prefix is
  `sk-ckx-`; the independent API switch is seeded off. Client discovery uses the
  official plain-text latest pointer and honors `client_version_lock_kimi`.
- `kimi_skills` carries native Skill bundles. Config TOML uses Kimi's
  `default_model`, `[thinking].effort`, native provider/model tables and a
  `default_permission_mode` of `manual`, `yolo` or `auto`. Kimi has no OS sandbox.
  Sync `content` carries an additional `mcp_servers` transport table with command/args/env or url/headers, and `owned_paths` includes each `mcp_servers.<name>`. The Kimi wrapper extracts those entries into native `mcp.json` (`mcpServers`) and removes that table before publishing native `config.toml`.
- Receiver protocol is `kimi-hooks-v1`, activity source `kimi-hooks`. Idle
  delivery waits for a native hook turn boundary or model-initiated listening.

### Kimi Code admin API

- `GET /admin/kimi/keys` — List Kimi gateway keys without credential bodies.
- `POST /admin/kimi/keys` — Issue a scoped sk-ckx- gateway key, returned once.
- `PATCH /admin/kimi/keys/:id` — Edit a Kimi gateway key's name and routing (`backend_engine`, `source`, `fallback`).
- `POST /admin/kimi/keys/:id/toggle` — Change a Kimi gateway key active state.
- `DELETE /admin/kimi/keys/:id` — Remove a Kimi gateway key.
- `GET /admin/kimi/settings` — Read gateway default_model and disabled.
- `POST /admin/kimi/settings` — Change gateway default model/switch; unsupported parameters rejected.
- `GET /admin/kimi/models` — List native catalog with enabled flags.
- `POST /admin/kimi/models/:model/toggle` — Enable/disable a Kimi gateway model.
- `GET /admin/kimi/config` — Read engine-specific managed config metadata.
- `POST /admin/kimi/config/render` — Preview native TOML config.
- `POST /admin/kimi/config/store` — Save managed Kimi config.
- `POST /admin/kimi/version` — Set/clear the independent exact CLI pin.
- `POST /admin/hosts/:id/kimi-version` — Set/clear a host-specific Kimi CLI pin.
- `POST /admin/runner/run-kimi` — Run a read-only subscription verification with no credential bytes returned.

## Fourth-engine contract: Kimi Code

Kimi (`ENGINE_KIMI`, `ckx`) participates in the same fleet assignment, master
switch, accounts, signed cxx configuration, sync, MCP, Skills, memory, secrets,
portal, daemon, Wake and reboot surfaces. Native transport and auth remain
engine-specific: `kimi-hooks-v1` has no idle push; the server alone refreshes
OAuth and hosts use access-only private `KIMI_CODE_HOME` projections. Headless
prompts are limited to 100000 UTF-8 bytes. Kimi headless plan starts are
explicitly rejected because `-p` cannot combine with `--plan`.
`/kimi/v1` is opt-in (off by default); native stream-json exposes neither token
usage nor stop reason. See [the ckx contract](interface-ckx.md) for the hook
lifecycle, launch identity, scoped credential and inference-only gateway agent.


## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude 2.1.92+ projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok 1.0.75+ projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle in 0.167.2; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.

## Host fleet model defaults

`GET /host/model-defaults/{engine}` returns the same model-default response as the admin GET, including the persistent-effort catalog and optional policy `stored_model`. It is read-only and creates no config document.

`POST /host/model-defaults/{engine}` accepts exactly `{model, reasoning_effort}`; both fields are required and `reasoning_effort: null` explicitly clears effort on a model without persistent efforts. Session-only efforts and invalid model/effort pairs return 422. All four engines use the existing `ModelDefaultsService` and native config representation. Unrelated settings, context-window choices and per-host overrides are preserved. Config changes and the `host.model_defaults.set` audit entry commit atomically, attributed to the source host. Existing config revisions serialize these saves with admin config writers.

Both methods require a valid API-key-authenticated active, unexpired host, normal IP and insecure-window admission, assignment to the requested engine, an enabled fleet engine and the API kill switch off. Non-VIP hosts are intentionally authorized to change these central fleet defaults. Explicit path/header/query engine hints must agree; this route never defaults a missing engine to Codex. Auth failures return the existing 401/403/423 admission errors.

The wrapper reloads the selected engine's signed config and uses its verified endpoint, CA and host key. GET runs asynchronously; save never launches a session or changes the remembered launch choice. POST has no automatic retry. An ambiguous failure triggers one GET readback to confirm the requested stored/effective model and effort. Offline or missing endpoints disable saving without blocking ordinary launching.

## Rescue media

`POST /rescue/v1/session` accepts a media bearer derived as
`rescue1.<host-id>.<hex HMAC-SHA256(host API key, "rescue1.<host-id>")>`.
Provision, once, each non-VIP insecure host whose FQDN is one of the rescue host names fixed in `api/src/services/rescue-identity.ts` (`rescue-owl` and `rescue-dalason` for RescueBake, `rescue-glacier` for the glacier rescue stick); no other host gets a media identity.
Keep their normal API keys outside the media. Rotating a parent key revokes
all copies of its media identity. These reservations survive inactivity
pruning. Explicit expiry and administrative removal still apply. The body carries `engine` (`codex|claude`) and `action` (`start|heartbeat|release|version`); the media bearer is recognized only on this route.

Send `engine` (codex or claude) and `action`. The version action returns
the effective engine version and update policy before approval. Open the
individual host window in Hosts to permit start and heartbeat. Start,
heartbeat and release share a client-generated session_id. Start reserves a
timed provider account and returns only the OAuth access material for that
engine. The client should heartbeat while running and release on exit. Closing
the window rejects further starts and heartbeats. A provider access token
already issued lives until its provider expiry. General Fleet APIs never
recognize media tokens. Media copies of one profile share its host window.

### Connection-owned authorization refresh

A state client may send `{"authorization_refresh":1}` in the payload of
`state_open`. With this opt-in, renewal of an existing bounded grant can use
a `state_ping` on the current stream, owner epoch and business revision.
Its payload contains only `ownership_mode: "connection"`, the current
`server_time` and a non-null `authorization_deadline`. Server time advances
strictly between compact renewals of the same revision. A business change,
or a switch to unbounded authority, still needs a full revision. The server
rechecks authority before sending, and closes on revocation. A client lacking
the opt-in continues to receive a full delta. See the communicator contract for processing and replay fencing.

## Plans: console routes, auto-ledger and coordinator presence

Plans (card #2) are durable work plans that agents write through the `plan_*` MCP
tools (see [MCP](MCP.md)). This section covers the operator surface and the
server-side observers. All admin routes need a session. Capabilities:
`plans.read` (every role; the decrypted order is narrower, see the detail
route), `plans.review` (owner, admin, fleet operator, trusted
user), `plans.manage` (owner, admin). They are enforced in both compatible and
strict modes, because plans had no pre-matrix caller.

Every write takes `request_id` (`^[A-Za-z0-9._:-]{8,64}$`) and runs as one owner
command under the principal `admin:<user id>`. A retry with the same id returns
the stored result with `replayed: true`. The same id with another body is 409
`command_id_conflict`. Writes answer the compact acknowledgement the tools use:
`{plan_id, slug, revision, object, object_key?, object_revision, status,
journal_seq, report_url, replayed}`. Errors keep the plan codes (`plan_not_found`,
`plan_revision_conflict` with `current`, `plan_transition_invalid` with `from`,
`to` and `allowed`, `plan_state_invalid`, `plan_decision_asked`, and
`validation_failed` with `field_errors`). No response carries a token or a token
hash, and revision snapshots don't either.

- `GET /admin/plans/state` (read): `{enabled, protocol_hosts: {ready, outdated},
  open_plans}`. `protocol_hosts` counts hosts with a live session, by whether one
  of them reports `plan_notice_version >= 1`.
- `PUT /admin/plans/state` (manage): `{enabled: boolean}` sets `plans_enabled`.
  Off stops new plans (`plans_disabled`); open plans drain.
- `GET /admin/plans` (read). Query parameters:
  - `project`: slug or id;
  - `state`;
  - `attention=1`: only plans that need the operator;
  - `archived=1`: include archived plans (they are hidden by default unless
    `state` is given);
  - `q`: title or slug substring;
  - `cursor` and `limit` (at most 100).

  Returns `{enabled, needs_operator, active, items, next_cursor}`. Items are
  ordered with answerable operator decisions first, then lost coordinators, then
  by `updated_at`. Each item carries `id, slug, title, state, outcome, revision,
  project {id, slug}, current_step, steps {accepted, terminal, total},
  operator_decisions, coordinator, coordinator_connected, needs_operator,
  coordinator_lost` and the timestamps. `coordinator` is `{address_id, name,
  host_id, engine, session_id, generation, connected, detached_at, session_ended,
  takeover_open, token_issued, assignment}` or `null`. `coordinator_lost` means
  the coordinator's session ended or has been detached for five minutes, and
  nobody is assigned.
- `GET /admin/plans/:id` (read; `:id` is the id or the slug). Returns `{enabled,
  plan, list, brief, base, start, target, coordinator, steps, decisions,
  complaints, ledger, handoffs, journal_tail, blockers, complete_ready,
  force_close, report}`.
  - `base.order` is the decrypted verbatim order only for a holder of
    `plans.manage` (owner, admin) or for the plan's requester when the
    requester is a console user (`requester.kind: "admin"` with that user's
    id). Every other reader gets `order: null` and `order_redacted: true`;
    `order_sha256` is always present. This holds in both authorization modes.
    MCP keeps the participant rule (D18).
  - `steps[]` adds `ready` and `waiting_on`.
  - `decisions[]` adds `board_batch_key`: the key the board stores this
    decision's group under (`null` without a `batch_key`). The board op
    `question_answer_group` takes that key, not the plan's own `batch_key`.
  - `blockers` is the completion gate (`null` once completed).
  - A completed plan is served from its `final` snapshot.
- `GET /admin/plans/:id/journal?cursor=&step=&limit=` (read): the cold journal,
  newest first.
- `GET /admin/plans/:id/checks?cursor=&step=&limit=` (read): the recorded checks,
  newest first.
- `GET /admin/plans/:id/revisions/:rev` (read): a `structural` or `final` snapshot.
- `POST /admin/plans/:id/steps/:step/review` (review): `{request_id,
  expected_revision, verdict: accept|reject, evidence}`. The step must be in
  `review`. Independence is `human`. Rejecting reopens the step, and active review
  hand-offs end.
- `POST /admin/plans/:id/steps/:step/decline` (review): `{request_id,
  expected_revision, reason}`. Any non-terminal step becomes `declined`. Its
  hand-offs are revoked and its claim token stops working.
- `POST /admin/plans/:id/complaints` (review): `{request_id, step, text,
  complaint_key?, mode?: reopen|follow_up, follow_up?: {key, title, goal, …}}`
  against an accepted or reviewed step.
- `POST /admin/plans/:id/decisions/:key/override` (review): `{request_id,
  expected_revision, choice_id?, text}`.
  - Works on a settled decision (`decided` by an agent, or `answered`). The
    decision becomes `answered` with source `console`, and the previous outcome
    moves to `supersedes`.
  - Every accepted step the decision blocked gets a system complaint "decision
    changed" and is reopened.
  - An `asked` decision is 409 `plan_decision_asked`: it settles through its
    project question.
- `POST /admin/plans/:id/coordinator` (manage): `{request_id, address_id,
  reason?}`.
  - Coordination moves to that agent address at once, without a token, so the
    previous coordinator token stops working. Every active hand-off is revoked.
  - The record goes into `coordinator_assignment`.
  - Only the assigned address may call `plan_coordinate`; others get 409
    `plan_coordinator_assigned`. Its call issues the token and consumes the
    assignment.
- `POST /admin/plans/:id/cancel` (manage): `{request_id, reason}`. The plan becomes
  `closing` with outcome `canceled`, and no new work starts.
  - If the ledger is already clear, the plan completes in the same command
    (`completed: true`).
  - Otherwise `open_ledger` lists what is left. The coordinator then completes the
    plan with `plan_complete {outcome: canceled}`, which only the ledger gate
    blocks, or the operator force-closes it.
- `POST /admin/plans/:id/force-close` (manage): `{request_id, reason, confirm_slug,
  outcome?: partial|failed|canceled}`.
  - `confirm_slug` must equal the plan slug, otherwise 422
    `plan_confirm_mismatch`.
  - The plan is archived into its `final` snapshot, and `force_close: {by, reason,
    leftovers}` lists the ledger entries that were never cleared.
  - The outcome defaults to `canceled`.
- `POST /admin/plans/:id/archive` (manage): `{request_id}`. Only a completed plan
  can be archived. It is then hidden from default lists.

**Identity.** A plan tool write without an agent identity answers 409
`plan_identity_required`. An authenticated host call without a native principal
fails a precondition; it is not an authentication failure. This matches the
board's `board_identity_required`.

**Several steps in one tool call.** `plan_step` (`action: claim`, `status:
review`) and `plan_review` take `steps`, 1 to 25 entries, instead of the per-step
fields: one owner command, one `request_id`, all or nothing. A refusal keeps the
code of the single call and adds `entry: {index, step_key}`; the answer lists
`steps: [{object_key, object_revision, status, ...}]`. Rules and fields:
[plans.md](plans.md#several-steps-in-one-call).

**Auto-ledger (D16).**
- Server-visible resources are recorded in the plan ledger inside the command
  that creates them: claims, Git Director worktrees and merge requests,
  watchdogs, agent-created schedules (not a watchdog's own schedule), transfers
  and slop jobs. The entry has `origin: "auto"` and `server_ref {table, id}`.
- An entry is recorded only when the acting agent address holds exactly one open
  plan role. The acting address is the native principal of the call, the command
  principal (`agent:` or `session:`), or the session the row records as its
  creator.
- With two or more roles nothing is recorded, and `plan_next` lists
  `unrecorded_server_resources`. Transfers and slop jobs record no agent, so they
  are never listed.
- The command that ends such a row verifies the entry (`verified`, method
  `server`): claim released, worktree released, merge request completed, watchdog
  finished, schedule deleted, transfer expired or deleted, slop job closed.
- `plan_complete`, cancel and force-close repeat the check for this plan's
  entries first. That covers rows that ended outside a watched command.

**Coordinator presence.**
- `plans.coordinator_detached_at` is set while the coordinator's live session has
  ended or has no proven transport attachment, and is cleared on reattach.
- Presence starts empty after an owner restart, so coordinators are stamped at
  boot and cleared as their sessions reconnect.
- Another address may take over with `plan_coordinate` five minutes after the
  stamp, or at once when the session ended.

**Events.** Every committed change to a plan table publishes `plan.changed
{plan_id, revision, state, tables}` once per plan. Changes to a plan's list
fields (created, state, outcome, archive, title, coordinator, detachment,
assignment) and the module switch also publish `plans.changed`.
`control_state.changed` still names the plan tables for owner-state
invalidation.
