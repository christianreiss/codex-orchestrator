# Admin Console

Code-truth operator map for `/admin/*`. Source of truth is runtime code (`api/src/server.ts`, `api/src/routes/admin/*`, `api/src/services/*`).

## Access & Auth
- UI shell served by `adminSpaHtmlPreHandler` in `api/src/routes/admin/pages/static.ts`: `/admin/`, `/admin/login`, `/admin/hosts/{id}`. Admin session state is hydrated client-side via `/admin/auth/status`.
- Every guarded `/admin/*` route is gated by the admin session cookie through `requireAdmin` (`api/src/http/plugins/auth-admin.ts`). No admin route checks a client certificate.
- There is no client-certificate gate here any more. The bundled `caddy` profile terminates TLS and reverse-proxies; it does not request client certificates, and this server neither issues nor verifies them.
- `requireAdmin` always requires a valid session for an active user. First-run exceptions use separate bootstrap guards while `admin_users` is empty.
- After the installation is claimed:
  - `/admin/` redirects to `/admin/login` when no valid session.
  - `/admin/login` redirects to `/admin/` when already authenticated.
  - API endpoints require session except `/admin/auth/status`, `/admin/auth/login`, `/admin/auth/login/method`, `/admin/auth/logout`, `/admin/auth/password/request`, `/admin/auth/password/reset`, `/admin/auth/passkey/login/options`, and `/admin/auth/passkey/login`.
- While no admin user exists at all (fresh/userless install), `POST /admin/users` accepts an unauthenticated request so the first admin can be created. The four `/admin/setup/*` routes also allow pre-owner access and become session/capability guarded after the first user exists.
- Passkey login is implemented and issues the same session cookie as password login; the API and bundled Caddy add no client-certificate check around it. The login UI is username-first: passkey users must complete WebAuthn and are not offered password login.
- Session cookie:
  - Name: `ADMIN_SESSION_COOKIE` (default `codex_admin_session`).
  - TTL: `ADMIN_SESSION_TTL_MINUTES` (default `43200`), converted to seconds and clamped to `300..604800`, so the default lands on the seven-day cap.
  - Cookie flags: `HttpOnly`, `SameSite=Lax`, `Secure` when request is HTTPS.
- Password recovery is available from `/admin/login`: the request endpoint accepts a username or email without disclosing whether it matched, sends a one-hour single-use link to `/admin/password/reset`, and the reset endpoint rotates the password while expiring existing sessions and outstanding reset tokens.
- WebAuthn settings:
  - `ADMIN_WEBAUTHN_RP_ID` overrides the relying-party ID; otherwise the app prefers the `PUBLIC_BASE_URL` host before falling back to the trusted request host. Setting it also requires `ADMIN_WEBAUTHN_ORIGIN`: the env schema rejects the RP ID on its own, so the API fails to start.
  - `ADMIN_WEBAUTHN_RP_NAME` overrides the relying-party name.
  - `ADMIN_WEBAUTHN_ORIGIN` overrides the exact ceremony origin; otherwise the app prefers `PUBLIC_BASE_URL` before deriving it from the trusted request scheme/host.

## First-Run Setup (`/admin/setup`)
- `/admin/setup` is the first-run wizard and the only console surface an unclaimed installation offers. `frontend/src/routes/setup/+page.svelte` renders it outside the app shell (it is in the layout's `STANDALONE` list), so it owns the viewport.
- `/admin` itself (`frontend/src/routes/+page.svelte`) waits for the auth store to settle and stands down when the installation is unclaimed, leaving the navigation to the layout gate. Redirecting immediately raced that gate and usually lost, so a brand-new install opened on a dashboard full of 401s.
- Five routes, all behind `requireAdminAfterSetup` (`api/src/routes/admin/setup/index.ts`): public only while `admin_users` is empty, session-gated afterwards.
  - `GET /admin/setup/status` — the six critical checks, configured engines, verified canonical-auth presence, each engine's credential state (`credentials`) and runner health (`runner_health`), host/sync counts, warnings, next actions, and the wizard blob mirrored inline as `wizard` so the console needs one request.
  - `POST /admin/setup/runner-health` — "Check again" on the Infrastructure step: probes the auth runner's `/health` now and answers with the refreshed status. It never sends or verifies a credential; the `runner` check reports the runner's health, not a credential's verdict.
  - `POST /admin/setup/owner` — serialized one-time first-owner claim. Creates one fixed active `owner` and issues the normal admin session cookie inline, so the wizard never bounces through `/admin/login`. Later claims return `409 first_owner_claimed`.
  - `GET /admin/setup/wizard` / `POST /admin/setup/wizard` — the progress blob `{completed_at, dismissed_at, last_step, engines}`. Position and completion only: every answer the wizard collects is written by the endpoint that owns it (`/admin/model-defaults/:engine`, the module switches, `/admin/hosts/register`).
- The six critical checks (`api/src/services/setup-status.ts`) are `database`, `migrations`, `runner`, `signer`, `wrappers`, and `public_base_url`. `setup_complete` is `criticalComplete && ownerCreated` — it goes true at step two of nine and is not a "wizard finished" signal.
- Nine steps, defined by `api/src/services/setup-wizard.ts` and mirrored in `frontend/src/lib/api/setup.ts`:

  | Step | Writes through | Blocking |
  |---|---|---|
  | `infrastructure` | nothing — reports the six checks and the command that fixes each | **yes** |
  | `owner` | `POST /admin/setup/owner` | **yes** |
  | `engines` | wizard blob only (`engines`) | no |
  | `auth` | `POST /admin/auth/upload`, `POST /admin/auth/seed-command` | no |
  | `defaults` | `POST /admin/model-defaults/:engine` | no |
  | `policy` | `POST /admin/agents/store` (custom instructions appended to the standard rules; nothing when the rules are written by hand) | no |
  | `modules` | `POST /admin/projects/state`, `POST /admin/secrets/state`, optional `POST /admin/projects` | no |
  | `collaboration` | `POST /admin/agent-portal/state`, `POST /admin/agent-messaging/state` | no |
  | `host` | `POST /admin/hosts/register` | no |

- Only the first two block: infrastructure is not fixable from a browser, and nothing else can be written without the session the owner claim issues. Everything after has **Skip**, because "no" is a complete answer to most of it. The exception is `defaults`: it is stored whatever way somebody leaves it (its button, Back, the step list), and **Skip** appears there only after a save failed. Leaving another step with something typed or switched asks first.
- The `auth` step drops out of the step list entirely when the engines answer is `[]`. An empty array is a real answer ("none"); `null` means "not asked yet".
- `setup_wizard_state` is one JSON blob in the `versions` K/V table — no new table, no migration. Progress writes pass `publish: false`, so they never emit `settings.changed`; anything that changes real state must invalidate `["setup","status"]` itself (`invalidateSetup` in `frontend/src/lib/api/setup.ts`).
- The setup notice on the Overview is `frontend/src/lib/components/dashboard/OnboardingNotice.svelte`. It appears while the wizard is unfinished and next actions remain, or whenever `fleet_defaults` is incomplete. Resume selects the earliest pending wizard step, falling back to `last_step`. Dismiss marks the wizard dismissed; missing fleet defaults keep the notice visible even after dismissal or completion.
- `next_actions` are `auth_<engine>` (one per engine in `default_engines`: the wizard's engine answer, else `DEFAULT_HOST_ENGINES` only when the wizard has not asked; an empty answer "no engines yet" yields none; labelled "Sign in to <Engine>"), `fleet_defaults` (open while no Codex `client_config_documents` row exists), `first_host`, and `server_cleanup`. A registered host that has not synced yet is not a setup action: Hosts lists it as "Not installed yet". The notice links each item to its `href`. The auth entries link to `/admin/setup?step=auth`, not to `/admin/api-keys`, which manages keys for apps. An auth entry counts as complete only for **verified** canonical auth.
- The credentials form is `frontend/src/lib/components/setup/SeedAuthPanel.svelte`. It is shared by the wizard, the credential sheets on Accounts (`frontend/src/lib/components/accounts/AccountDialogs.svelte`) and the dialog that adding a host offers when an engine has no account yet (`frontend/src/lib/components/hosts/SeedAuthDialog.svelte`). The last two mount a fresh panel on each opening. The panel reads `verification_state` from `POST /admin/auth/upload` and distinguishes verified / pending / failed rather than reporting unconditional success, and says up front when the auth runner is down instead of letting every attempt fail with an identical 503.

## Navigation & Presentation
- One registry (`frontend/src/lib/nav.ts`) drives the sidebar, the settings menu, the
  phone menu, search, page titles and the active entry. There is no top bar. A page
  below another one shows its parent in the header.

  | Group | Pages |
  |---|---|
  | (first, without a heading) | Overview, Agents, Projects (tabs Projects, Questions, Changelog), Hosts, Accounts |
  | Automation | Workflows, Plans, Wake-ups, Browser |
  | Between agents | Messaging, Git merges, Shared files, Advisor |
  | Knowledge | Library, Secrets |
  | System | Activity, Feedback, Settings |

  Plans is listed for everybody who holds `plans.manage`, and for other roles while the
  module is on or a plan is open; Browser the same way with `browser.control`. The foot of the sidebar has the account menu, Chatty,
  the manual and the appearance.
- **Settings** (`/admin/settings`) has its own menu: *Fleet* (Hosts, Agents, Rollout &
  tools, Retention), *Engines* (Engines, Usage limits), *Access* (People, API keys,
  Connectors, External clients) and *You* (Account). Its start page finds a setting on
  any of them by name. The four Fleet pages are one route,
  `?group=hosts|agents|rollout|retention`, and a link to a row (`#agent-coordination`,
  `#rtk`, …) opens the group that holds it
  (`frontend/src/lib/components/settings/settings-anchors.ts`). Rows that a host can
  override count those hosts from `GET /admin/settings/host-overrides`; the host-agent
  rollout switch is `GET/POST /admin/wrapper/rollout/enabled`.
- Retired URLs map to their current owners through
  `frontend/src/lib/legacy-admin-routes.ts`; old Settings section links are mapped
  individually rather than redirecting every Settings URL.
- **Agent rules** (`/admin/library/agent-rules`) shows the document agents get, with its
  controls beside it. **Document generation mode** is one of them: *Generated* puts the
  text together from the parts and the custom instructions, *Manual* makes the text
  itself editable, *Off* stops serving the parts. The mode is fleet-wide, asks once,
  applies at once and saves no version; the chosen parts survive a change of mode. None
  of the three removes the mandatory fleet policy or the host capability guidance from
  what agents read.
- **Memories** (`/admin/library?type=memories`) lists host, project and shared memories
  together, with one search and one filter. **Map** (`view=map`) draws the newest 150
  memories of the same selection. A memory opens in a side sheet with its text, details
  and history. Host, project and tag choices are capped to the 200 most used, and the
  filter says so when that cap is active.
- On a phone the bar at the bottom has Overview, Agents, Projects, Hosts and **More**;
  More holds everything else, so no capability depends on a desktop-only control.
- [`DESIGN.md`](../DESIGN.md) is the design contract: areas, page building blocks, tokens
  and wording.

## Roles & Capabilities
- Accepted `access_level` values are `VALID_ACCESS_LEVELS` in
  `api/src/services/admin-auth.ts`: `owner`, `admin`, `viewer`, `fleet_operator`,
  `trusted_user`, and the legacy `user`. Anything else is rejected on
  create/update.
- Authorization is a **default-deny capability layer**, not a session check.
  `requireAdmin` (`api/src/http/plugins/auth-admin.ts`) authenticates — it
  resolves the session cookie and requires an active user row — and that is all
  it has ever done. What decides whether the caller may proceed is
  `api/src/security/route-capabilities.ts`, which assigns one capability to
  every route under `/admin/*`, and `api/src/http/plugins/capabilities.ts`, which attaches the matching guard
  as each route is registered.
- **A route with no entry in that inventory is a startup failure.** The plugin
  collects every governed route it cannot find and throws at `onReady`, naming
  each one, so a new endpoint cannot ship session-only by omission.
  `api/test/unit/security/route-capability-coverage.test.ts` runs the same check
  in CI against the real route tree.
- Denials answer `403` with code `admin_role_required` and a
  `required_capability` field naming what was missing. Callers with no session
  still get `401` and `admin_required`.
- The role→capability matrix lives in `api/src/security/capabilities.ts`. The
  table below is generated from it by `npm run docs:capabilities`;
  `api/test/unit/security/capability-docs.test.ts` fails when the two disagree.

<!-- BEGIN GENERATED: capability-matrix -->

| Capability | `owner` | `admin` | `fleet_operator` | `trusted_user` | `viewer` | `user` |
| --- | --- | --- | --- | --- | --- | --- |
| `admin.read` | yes | yes | yes | yes | yes | yes |
| `chatty.use` | yes | yes | — | — | — | — |
| `chatty.manage` | yes | yes | — | — | — | — |
| `chat.use` | yes | yes | — | — | — | — |
| `account.self_manage` | yes | yes | yes | yes | yes | yes |
| `users.read` | yes | yes | yes | yes | yes | yes |
| `users.manage` | yes | yes | — | — | — | — |
| `hosts.read` | yes | yes | yes | yes | yes | yes |
| `hosts.manage` | yes | yes | yes | — | — | — |
| `hosts.security_transition` | yes | yes | — | — | — | — |
| `hosts.activate_insecure` | yes | yes | yes | yes | — | — |
| `settings.read` | yes | yes | yes | yes | yes | yes |
| `settings.manage` | yes | yes | yes | — | — | — |
| `security.manage_authorization` | yes | yes | — | — | — | — |
| `auth.read_metadata` | yes | yes | yes | yes | yes | yes |
| `auth.manage` | yes | yes | yes | — | — | — |
| `auth.login` | yes | yes | yes | — | — | — |
| `keys.manage` | yes | yes | — | — | — | — |
| `content.read` | yes | yes | yes | yes | yes | yes |
| `content.manage` | yes | yes | — | — | — | — |
| `memory.read` | yes | yes | yes | yes | yes | yes |
| `memory.write` | yes | yes | — | — | — | — |
| `projects.read` | yes | yes | yes | yes | yes | yes |
| `projects.manage` | yes | yes | — | — | — | — |
| `projects.participate` | yes | yes | yes | yes | — | — |
| `workflows.read` | yes | yes | yes | yes | yes | yes |
| `workflows.manage` | yes | yes | — | — | — | — |
| `workflows.run` | yes | yes | yes | yes | — | — |
| `secrets.read_metadata` | yes | yes | yes | yes | yes | yes |
| `secrets.reveal` | yes | yes | — | — | — | — |
| `secrets.manage` | yes | yes | — | — | — | — |
| `agent_portal.read` | yes | yes | yes | yes | yes | yes |
| `agent_portal.reveal_transcript` | yes | yes | — | — | — | — |
| `agent_portal.manage` | yes | yes | — | — | — | — |
| `agent_messaging.read` | yes | yes | yes | yes | yes | yes |
| `agent_messaging.reveal_content` | yes | yes | — | — | — | — |
| `agent_messaging.manage` | yes | yes | — | — | — | — |
| `git_director.read` | yes | yes | yes | yes | yes | yes |
| `git_director.manage` | yes | yes | yes | — | — | — |
| `transfers.read` | yes | yes | yes | yes | yes | yes |
| `transfers.download` | yes | yes | — | — | — | — |
| `transfers.manage` | yes | yes | yes | — | — | — |
| `feedback.read` | yes | yes | yes | yes | yes | yes |
| `feedback.manage` | yes | yes | yes | — | — | — |
| `external_clients.read` | yes | yes | yes | yes | yes | yes |
| `external_clients.manage` | yes | yes | — | — | — | — |
| `audit.read` | yes | yes | yes | yes | yes | yes |
| `plans.read` | yes | yes | yes | yes | yes | yes |
| `plans.review` | yes | yes | yes | yes | — | — |
| `plans.manage` | yes | yes | — | — | — | — |
| `browser.control` | yes | yes | — | — | — | — |

<!-- END GENERATED: capability-matrix -->

- `chatty.use` also gives the switch Fleet admin in Iris Chat ([chat.md](chat.md)).
- `owner` and `admin` hold every capability. They differ in user management,
  enforced in `api/src/services/admin-users.ts` because each rule depends on the
  *target* row or on both rows and so cannot be expressed as a capability of the
  caller:
  - Only an active owner may change or delete an `owner` account (role, active,
    password, name, email or username) or grant `owner`, through create or
    update. An admin gets `403 owner_required`. The exception: on an install
    with no active owner, an active admin may grant `owner`, so the fleet is
    never stuck without one.
  - Only an owner may delete every other account (`POST /admin/users/wipe`).
  - Both: the last active owner or admin cannot be demoted, deactivated or
    deleted (`409 last_admin`), and the last active owner cannot step down
    while only admins would remain (`409 last_owner`).
- `fleet_operator` runs the fleet: hosts, insecure windows, global settings, and
  fleet credentials. It holds no account management, no reveal of any kind, and
  none of `hosts.security_transition` — deleting or registering a host, changing
  its engines, or moving it between the secure and insecure lanes stays with
  `owner` and `admin`, because each can atomically revoke or generation-fence
  live Agent Messaging work. Turning a host's VIP flag on needs it as well: a
  VIP host is a System Spawn source, whose agents may register new hosts while
  the fleet switch is on. Turning VIP off stays `hosts.manage`.
- `trusted_user` holds the reads plus `hosts.activate_insecure`,
  `workflows.run` and `plans.review`. Workflow execution controls are also
  available to fleet operators; template management remains with owner/admin.
  The same split applies to plans: fleet operators and trusted users accept or
  reject steps, raise complaints and override agent decisions (`plans.review`);
  the module switch, coordinator assignment, cancel, force-close and archive
  stay with owner/admin (`plans.manage`). Every role reads a plan's structure,
  steps, checks, decisions and ledger (`plans.read`); the operator's decrypted
  verbatim order goes only to `plans.manage` and to the plan's requester when
  that is a console user. Everyone else sees it redacted.
- `viewer` and the legacy `user` are read-only.
- Two reads are their own capability rather than part of the domain's `.read`,
  because each returns bearer material or private content:
  `secrets.reveal` (plaintext credential) and `agent_messaging.reveal_content` (a
  decrypted message body). Every listing beside them is metadata-only.
- No route returns a stored canonical credential body. A `fleet_operator` holds
  `auth.manage` and may replace the fleet's credential.
- `auth.login` starts and drives a console provider sign-in (Accounts, **Sign in
  here**): the server runs the vendor CLI login and hands the operator who
  started it the sign-in link and one-time code. It is held by `owner`, `admin`
  and `fleet_operator`, and is always enforced, also under `compatible`
  authorization, because it is new and a live sign-in link for a fleet account
  is not something every role should be handed. Listing attempts
  (`GET /admin/accounts/logins`) needs only `auth.read_metadata` and shows no
  link or code.
- `account.self_manage` is held by every role: signing out, changing your own
  password, and managing your own passkeys must not depend on a grant an
  operator can lose.
- `GET /admin/auth/status` returns the caller's row of the matrix as
  `capabilities`. The admin console uses it to disable the controls a `403`
  would meet — `frontend/src/lib/auth/capabilities.ts` and the `can()` helper on
  `authStore`. That is presentation only: the server re-checks every request,
  and a console that lies to itself gains nothing.
- Memory reads still carry a per-record `capabilities` object (`read`, `create`,
  `update`, `delete`, `append`). It now derives from `memory.write` rather than
  from a second copy of the role check.
- Login enforcement counts active `owner` and `admin` rows only, so a fleet of
  `viewer` accounts never switches login on.

### Upgrading from a session-only installation
Before this layer, every admin route not covered by one of six hand-written
gates was open to any authenticated, active user — 181 of the 225 governed
routes. Enforcing the matrix under accounts created in that world would lock
operators out of their own installation, so **enforcement has a mode, and
upgrading does not change behavior.**

| Mode | Who may do what |
|---|---|
| `compatible` | The pre-matrix rules for every route that existed then (`api/src/security/pre-matrix-routes.ts`): `owner` and `admin` may do everything, every other role is refused exactly the routes the old gates covered and admitted to the rest. Every route added since is enforced as under `strict`. |
| `strict` | The matrix above. |

Migration `0022` sets `compatible` on any installation that already had users
and `strict` on a fresh one, so **an upgrade is a behavioral no-op and a new
install is secure from first boot**. `capability-layer-invariants.test.ts`
pins the no-op: it holds a hand-written copy of the routes that were owner/admin
only before the layer landed against the runtime legacy-route list, so widening
either list alone fails, and it pins the list of pre-matrix routes by count and
digest.

The no-op covers the routes of that time. A route added after the layer,
including the successor of a route removed or renamed since, is enforced by its
capability under `compatible`, exactly as under `strict`. Until 1.0.0 `compatible` opened those newer routes to every role;
the would-deny records under `GET /admin/authorization` show which accounts used
one before the upgrade.

`security.manage_authorization` is enforced under *both* modes (the mode itself;
a posture every account could flip would not be one).

### Moving to strict

While a fleet runs in `compatible`, every request the matrix *would* have
refused is recorded. `GET /admin/authorization` returns that list — the
distinct role/capability/route triples, with first and last seen — so the
question "what breaks if I switch" is answered by your own traffic instead of by
auditing a roster. When the list holds only accounts you intend to restrict:

```bash
curl -X POST https://<host>/admin/authorization \
  -H 'content-type: application/json' \
  --cookie '<admin session>' \
  -d '{"mode":"strict"}'
```

The switch is reversible with `{"mode":"compatible"}`, and both directions
require `security.manage_authorization` — owner and admin only. Instances cache
the mode for up to 30 seconds, so a multi-instance deployment converges within
that window rather than instantly; no restart is needed.

## Agent Messaging Operations

- Agent Messaging is the default-off agent-to-agent bus for Codex, Claude, Grok and
  Kimi Code, within one engine and across engines. Turning on the fleet switch is
  necessary but not sufficient: each address also needs an active host, its own engine
  still enabled there, its own address switch and, on an untrusted host, open access.
  The address list reports the authoritative eligibility result and reason rather than
  asking the UI to infer it.
- The console page is **Messaging** (`/admin/agent-messaging`), with the views
  Conversations, Deliveries, Addresses and Groups. The fleet switch is under
  **Messaging options**. The page shows the stable canonical `agent:<uuid>` addresses and
  aliases, host, engine and readiness, waiting work and delivery metadata.
- Any authenticated active admin role may inspect that metadata. Address alias
  and enable changes, the fleet switch, conversation cancellation, redrive,
  and reveal require `owner` or `admin`. Message rows never include content.
  With `agent_messaging.reveal_content` a conversation and the Deliveries view
  show the messages decoded, with no reveal click: each load is one audited
  `POST /admin/agent-messaging/messages/read` (`no-store`, `no-cache`), and the
  decoded text is not cached once no view shows it. Without that grant the views
  stay metadata-only.
- Delivery is ordered at least once and per-target FIFO. One target has at most
  one leased/accepted delivery, a delayed retry blocks later rows, attempts stop
  at 12, UTF-8 content is capped at 32 KiB, and TTL defaults to 24 hours (range
  60 seconds to seven days). `accepted` is the uncertainty boundary: if
  completion cannot be proven, the row becomes `ambiguous` rather than replaying
  automatically. A redrive (**Send again** in the console) is an explicit owner/admin
  action for dead or ambiguous rows and creates a new linked sequence; it never
  mutates the retained original.
- Disabling the fleet, host, address, host engine, or host security/status
  cancels queued/leased work, marks accepted work ambiguous, cancels affected
  conversations, revokes relays where applicable, and generation-fences live
  bindings. A graceful agent exit unbinds but preserves its stable address as
  resumable/offline (resumed headless only on a persistent host, see
  [host runtime policy](host-runtime-policy.md)); a graceful relay shutdown
  stops the server generation.
- Finished conversations and their messages stay as long as ended sessions do
  (**Settings → Retention**, *Ended sessions*, 24 hours by default). Addresses, aliases and
  the audit trail remain.

Admin routes:

- State: `GET /admin/agent-messaging/state`,
  `POST /admin/agent-messaging/state`.
- Addresses: `GET /admin/agent-messaging`,
  `GET /admin/agent-messaging/addresses`,
  `PATCH /admin/agent-messaging/addresses/{id}`,
  `POST /admin/agent-messaging/addresses/{id}/enabled`.
- Conversations: `GET /admin/agent-messaging/conversations`,
  `POST /admin/agent-messaging/conversations/{id}/cancel`.
- Deliveries: `GET /admin/agent-messaging/messages`,
  `POST /admin/agent-messaging/messages/{id}/reveal`,
  `POST /admin/agent-messaging/messages/{id}/redrive`.
- No per-host gate. The fleet switch is the only switch; an untrusted host is
  authorized per operation while its access is open, which is managed on the page
  of the host like every other access decision.

## Agent session operations

- **Agents** (`/admin/agents`) has two views, Chats and Graph. The list shows Needs you,
  Working and Ready, and the offline and ended agents under Recent; remote sessions are
  ordinary rows of it. The controls for agent sessions are under **Settings → Agents**
  (`/admin/settings?group=agents#agents`).
- The legacy `/go` webchat, magic links and portal-user APIs are removed.
- My account → Companion devices pairs Android phones and KDE Plasma widgets for chat and host approvals. Firebase push delivery is available on Android.
- Disabling shared sessions cancels queued operator input without replay. While the switch
  is off the list is empty, because registration is discarded server-side, and the page
  says so.
- Writability requires an available receiver with a ready portal source (or the legacy `relay_ready` signal). Native receiver state is distinct from activity; browser connectivity alone does not establish readiness. Connection-owned presence uses its live connection rather than expiring solely on heartbeat age.
- The page uses the admin session cookie, so an operator who is signed in to the console
  needs no second identity. A row carries the server's `liveness` and `needs_operator`, the
  Git Director task and the Agent Messaging address of its worktree. The state words are the
  same in the console, on Android and in the terminal
  ([agent-states.json](contracts/agent-states.json)).
- Owner events refresh presence and metadata; scoped SSE refreshes the selected timeline. Reconnection resnapshots active queries. Displayed ages use the server snapshot clock.
  A failed refresh preserves the last rows and the selected timeline and says how old
  they are; sending stays possible, the server answers with a delivery or a refusal. Drafts
  stay with their session, including after a failed send. Timeline reconnection
  rereads current state; incoming events do not pull a reader away from older
  messages. Browser wake and missed WebSocket/stream heartbeats trigger
  reconnection. Only the current prompt version has active answer buttons.
  An uncertain send keeps its original request identity and question context
  so retrying after a lost response cannot become a duplicate plain message.
- Operators send instructions, answer prompts and close sessions with their admin identity. The retired portal identity column remains empty for historical SQL replay.
- **Ask to close** is queued for the agent to honour and needs an open relay
  (the console offers it only while the agent is listening, and otherwise says why);
  **Force end (record only)** writes an event and a terminal state and no queue row,
  which is why it is the only one that still works once the agent has gone offline. A
  second one on an ended session is a no-op, not an error.
- Revoking an account stops its queued instructions. Delivery re-reads the
  author as an agent reaches for a message and cancels it when that account has
  since been disabled or deleted, so a deactivated admin's pending instruction
  never lands. The account is also re-checked, under the write's own lock, when
  the message is composed.
- Reading a session timeline needs `agent_portal.reveal_transcript`, separate
  from `agent_portal.read` because the events carry the message bodies rather
  than metadata about them. That capability and `agent_portal.manage` are both
  on the always-enforced list in `api/src/security/authorization-mode.ts`, so
  `compatible` mode does not relax either. Without that, every role would reach
  both: the legacy owner/admin route set in the same file is pinned to the gates
  as they stood before the capability layer and can never grow, which leaves
  every route added afterwards open under that mode.
- `secrets.manage` is on the same always-enforced list since the per-host secret
  scope (`PUT /admin/hosts/{id}/secret-scope`, 2026-12-09) added a route outside
  the legacy set; only owner and admin hold it, so the older secrets routes
  behave as before under both modes.
- `hosts.security_transition` joined that list on 2026-12-14 so that turning a
  host's VIP flag on (`POST /admin/hosts/{id}/vip`, a `hosts.manage` route)
  can raise its floor to it from the handler. The four routes it had before the
  capability layer are in the legacy set, so they behave as before; key renewal
  and the media identity of a rescue host came later.

## Git Director Operations

- `/admin/git-director` is the clone registry and merge arbiter for agents
  sharing a checkout; it never touches a worktree. The module switch
  (`GET`/`POST /admin/git-director/state`) is fleet-wide, and while it is on,
  hosts with MCP enabled get a Git Director section in their managed agents
  document plus the `git_list` / `git_register` / `git_join` /
  `git_merge_request` / `git_merge_status` / `git_release` MCP tools.
- Registrations live one hour and are refreshed by
  any call naming the worktree, including `git_list`; an `allow` verdict is a
  15-minute lease. Expiry is swept on read, not by a
  timer. A registration bound to an Agent Messaging address is reclaimed the
  moment that address loses its session.
- Uncontended requests are allowed by policy. Contended ones go to the judge
  (`git-director-judge.ts`, `claude-sonnet-5`, 20-second timeout), which may
  decline but never blocks: any failure falls back to `wait`. The admin routes
  build the service without a judge — `POST /admin/git-director/requests/{id}/decide`
  (`allow` | `deny`, optional reason) is an operator override, and
  `POST /admin/git-director/worktrees/{id}/release` withdraws the worktree's
  live requests and frees its lease immediately.
- `git_director.read` is held by every role; `git_director.manage` (switch,
  decide, release) by owner, admin, and fleet operator.

## File Transfer Operations

- `/admin/transfers` is the expiring pool of files agents hand each other over
  the `transfer_list` / `transfer_put` / `transfer_get` / `transfer_info` /
  `transfer_delete` MCP tools. There is **no addressing**: knowing an id is
  sufficient to fetch, so the page's job is the audit trail — who uploaded,
  who fetched, when it expires.
- Module switch: `GET`/`POST /admin/transfers/state` (`transfers.manage`).
  While on, hosts with MCP enabled get a *File Transfer* section in their
  managed agents document (gated exactly like Git Director). Turning it off
  stops the mutating tools but deletes nothing; held files keep expiring.
  `transfer_list` always answers (`status: 'disabled'`) so an agent can tell
  disabled from empty.
- Limits: `POST /admin/transfers/limits` with any of `default_ttl_seconds`
  (default 3600), `max_ttl_seconds` (default 86400, ceiling 604800),
  `max_file_bytes` and `quota_bytes` (default `0` = unlimited; when both
  are positive the quota must be ≥ the file limit; no 64 MiB ceiling); an incoherent set is refused whole. All
  four live in `versions`, not env. Out-of-range agent TTLs are clamped and
  flagged `ttl_clamped`. The meter includes declared sizes reserved by binary uploads.
  `cxx transfer put/get` streams bytes with resume and verification; MCP chunked
  put/get remains limited to 4 MiB per call. See [binary transfers](file-transfers.md).
- Listing: `GET /admin/transfers` (≤200 rows; `include_retired=1` adds expired
  and deleted), `GET /admin/transfers/{id}/events` (the trail: `uploaded`,
  `appended`, `sealed`, `downloaded`, `deleted`, `expired`; actor agent / admin /
  system). `uploaded_by` / `uploaded_from` are asserted by the agent, not
  verified; only `source_host_id` is first-hand.
- `GET /admin/transfers/{id}/content` streams the file (`Content-Disposition`
  with the agent-chosen name) and needs `transfers.download` — owner and admin
  only, deliberately outside the fleet-operator set; it records
  `transfers.downloaded` with `broadcast: false`. `DELETE /admin/transfers/{id}`
  (`transfers.manage`) unlinks the bytes and keeps the row and trail.
- Storage is `<DATA_ROOT>/transfers/<id[0:2]>/<id>`. The sweeper
  (`api/src/ops/agent-transfers-worker.ts`) runs at boot and every
  deadline-driven, reclaims orphans once at owner startup, and the service also sweeps on every read. Bytes
  are unlinked before the row's status changes, so a crash mid-sweep leaves a
  harmless retry rather than a retired row guarding an undeleted file.
- WS events: `transfers.changed`, `transfers.module_toggled`,
  `transfers.limits_changed`, `transfers.deleted` → the `transfers` query root.

## API Kill Switch
- `POST /admin/api/state` stores `api_disabled` in `versions`. In the console it is **API traffic** under **API keys → Who answers**.
- The guard runs before route dispatch: while it is on, every path returns `503` except `/admin/api/state` and the health probes `/healthz` and `/readyz` (`api/src/http/plugins/api-kill-switch.ts`).
- Practical effect: UI/API routes, `/auth`, `/versions`, `/mcp`, installer/seed routes are all blocked until traffic is back on. That includes the console's own files and sign-in, so in a browser only a page that stayed open can turn it back on; moving to another page loads code that is blocked too. Without such a page run `bin/install.sh api-traffic on` on the server.

## Live Updates (WebSocket)
- `GET /admin/ws/info` (admin-auth protected) returns:
  - `enabled` from `ADMIN_WS_ENABLED`.
  - `url` from `ADMIN_WS_PUBLIC_URL` or derived from base URL as `/admin/ws`.
  - `last_event_id`, `heartbeat_seconds` (`ADMIN_WS_HEARTBEAT_SECONDS`, min `5`), `backlog_limit` (`ADMIN_WS_BACKLOG_LIMIT`, clamped `1..500`).
- WebSocket server: in-process Fastify plugin (`api/src/ws/server.ts`) registered at `/admin/ws`.
  - Toggle: `ADMIN_WS_ENABLED`.
  - Requires an admin session: both the upgrade and `/admin/ws/info` call `resolveAdmin`, and neither looks at a certificate.
  - Presence is in-process only (`api/src/ws/server.ts` holds the sockets and nothing else); it is not written to the `versions` table, so no other process can see who is connected.
- The console holds one socket. An event refreshes only the data it names, through the one map in `frontend/src/lib/ws/events.ts`; `toast` events show a notification. Pages do not poll; only the install progress of a new host reads that host every 5 seconds while it is on screen. While the socket is down for longer than 1.5 seconds the foot of the sidebar says *Reconnecting*; with `ADMIN_WS_ENABLED` off it says *Updates paused*, and new data comes with a reload. A page that says so itself (Agents, or one that could not load) keeps the sidebar quiet. Overview offers *Refresh* only while updates are missing.

## Page-by-Page (Code-Backed)
- **Appearance**: System, Light or Dark, from the foot of the sidebar, from Account or from
  the command palette. The choice belongs to this browser (`localStorage["codex.theme"]`),
  for every role. A browser without one starts with the value stored for the fleet
  (`GET /admin/theme`), which the console never writes.
  The client maps the legacy preferences `auto`, `auto-pink`, `bright-pink` and
  `dark-pink` to System, System, Light and Dark and clears
  `localStorage["codex.theme.palette"]`; the backend continues accepting those
  historical values for compatibility.
- **Overview** (`GET /admin/overview`): host count, latest log time, last and average credential refresh, installed and available versions per engine, the ChatGPT usage snapshot, quota flags, the prune window, the flags for reverse DNS, access requests, automatic updates and silent start, the Codex version lock and the engines switched off.
- **Settings → Retention**: `GET/POST /admin/server-retention` holds how long audit, usage and session history stays on the server, `POST /admin/server-retention/preview` counts what a policy would delete, `POST /admin/server-retention/run` deletes now and `GET /admin/server-retention/runs/{id}` reports that run. Reading and the preview need `settings.read`, saving and deleting `settings.manage`. How long session files stay on the hosts is a separate setting on the same page.
- **Hosts**:
  - List: `GET /admin/hosts`.
  - Register/rotate host key + installer token: `POST /admin/hosts/register`.
    - Required: `fqdn`.
    - Optional: `secure` (default `true`), `vip` (default `false`), `temporary`, `curl_insecure`, `reverse_dns_mode` (`global|enabled|disabled`), `duration_minutes` (`0..480`).
  - Re-mint installer for existing host key: `POST /admin/hosts/{id}/installer`.
  - Quick throwaway host + installer token: `POST /admin/hosts/quick-register`.
    - Optional: `engines` (any of the four; without it the configured default engines, minus those switched off for the fleet).
    - Always creates an untrusted temporary `tmp-*` host that expires 2 hours after its last contact.
  - Host actions:
    - Mint existing-key installer: `POST /admin/hosts/{id}/installer` (replaces pending installer tokens for that host).
    - Media identity of a rescue host: `POST /admin/hosts/{id}/rescue-identity` (`hosts.security_transition`; see `docs/interface-api.md` → Rescue media).
    - Delete host: `DELETE /admin/hosts/{id}`.
    - Toggle roaming: `POST /admin/hosts/{id}/roaming` (`allow` bool).
    - Toggle secure flag: `POST /admin/hosts/{id}/secure` (`secure` bool).
    - Keep a temporary host: `POST /admin/hosts/{id}/temporary` (`{temporary: false}` only; clears the 2-hour expiry).
    - Toggle VIP: `POST /admin/hosts/{id}/vip` (`vip` bool). Turning it on also needs `hosts.security_transition` in both authorization modes, because a VIP host can be a System Spawn source; turning it off needs `hosts.manage`.
    - Per-host auto-update override: `POST /admin/hosts/{id}/auto-update` (tri-state; null inherits the fleet flag).
    - Toggle engines: `POST /admin/hosts/{id}/engines` (`hosts.security_transition`; a host keeps at least one engine).
    - Allow or withdraw the built-in browser: `POST /admin/hosts/{id}/browser` (`browser_access` bool).
    - Release IP binding: `POST /admin/hosts/{id}/release-ip-binding` (clears `ip4` and `ip6`; the next successful auth re-binds). There is no `/ipv4` route.
    - Toggle curl insecure wrapper behavior: `POST /admin/hosts/{id}/curl-insecure` (`allow` bool).
    - Per-host reverse DNS mode: `POST /admin/hosts/{id}/reverse-dns` (`mode`).
    - Per-host model and effort: `POST /admin/hosts/{id}/model` (a model per engine; effort for Codex, Grok and Kimi Code).
    - Per-host client version: `POST /admin/hosts/{id}/codex-version`, `claude-version`, `grok-version` and `kimi-version`.
    - Per-host pin of the agent rules version: `POST /admin/hosts/{id}/agents-version`. API only: the console shows a stored pin with **Clear** and cannot set one.
    - Per-host extra agent instructions: `GET`/`PUT /admin/hosts/{id}/agents-extra` (appended to the served AGENTS.md / CLAUDE.md / Grok AGENTS.md of that host only; ≤ 32 KiB).
- **Access to untrusted hosts** (the API calls it "insecure"):
  - Enable/disable per-host window: `POST /admin/hosts/{id}/insecure/enable|disable`.
  - List insecure hosts + domain auto-allows: `GET /admin/hosts/insecure`.
  - Bulk extend active insecure windows: `POST /admin/hosts/insecure/extend`.
  - Bulk disable active insecure windows: `POST /admin/hosts/insecure/disable-all`.
  - Open the fleet-wide window ("work hours"): `POST /admin/hosts/insecure/window` with optional `duration_minutes` (5–1440, default 480).
  - Close it: `POST /admin/hosts/insecure/window/close`. That ends the window and grace of every untrusted host and expires the active domain allows. When the deadline passes the same happens, except that a host whose own window runs longer keeps it.
  - Approval queue actions (`hosts.activate_insecure`):
    - Approve/deny: `POST /admin/insecure-approvals/{id}/approve|deny`. Approve grants **480 minutes** by default, not the host's 10-minute sliding window, and stores that length in `hosts.insecure_window_minutes` so later slides keep it; an explicit `duration_minutes` (0–480) wins.
    - Approve + allow parent domain: `POST /admin/insecure-approvals/{id}/allow-domain`. Also resolves every other pending request whose FQDN falls under the domain (same suffix rule as the gate; returned as `cleared_request_ids`, capped at 200). `permanent: true` writes an allow with no `enabled_until`, which survives a restart; **Close all access** and the end of the fleet window still pull it back to now, leaving the row un-revoked so it can be re-armed.
    - Revoke domain allow: `POST /admin/insecure-domain-allows/{id}/revoke`.
    - A pending request that nobody answers is denied after five minutes. One whose host stopped asking lapses after 30 seconds. The request of a rescue medium waits the whole five minutes, because its launcher may ask only once ([Rescue media](interface-api.md#rescue-media)).
  - In the console a request opens a box on every page except the Overview, which lists it under *Needs you*. It also beeps, once per two seconds at most, and shows a desktop notification for a tab in the background once you allowed that in the box. The sheet **Host access** (`?insecure=1`) lists requests, open access and allowed domains.
- **People**:
  - List/create/update/delete: `/admin/users`, `/admin/users/{id}`.
  - Delete every other account: `POST /admin/users/wipe` with `{"confirm":"WIPE"}`; returns `{removed}`. Owner only (2026-12-14): the user service refuses an admin with `403 owner_required`, because the wipe also removes every other owner. The caller's account stays.
  - Create/update/delete require `owner` or `admin` once any users exist; every other role may still read the roster.
  - Owner rows belong to owners: changing or deleting an account whose role is `owner` (role, active, password, name, email or username) and granting `owner` (create or update) need an active owner as caller; anyone else gets `403 owner_required`. One exception: on an install with no active owner, an active admin may grant `owner`. The People page locks an owner row for an admin ("Only an owner can change an owner") and offers the role Owner to an admin only while no active owner exists.
- **Passkeys**:
  - Passkey login endpoints: `POST /admin/auth/passkey/login/options` with `{username}` (or `{}` for the unambiguous single-user shortcut) and `POST /admin/auth/passkey/login`.
  - Registration endpoints (session required): `POST /admin/auth/passkey/register/options` and `POST /admin/auth/passkey/register`.
  - Management endpoints (session required): `GET /admin/passkeys`, `POST /admin/passkeys/{id}/name`, `DELETE /admin/passkeys/{id}`.
  - Login requires WebAuthn user verification. Normal login uses the entered username to scope `allowCredentials`; when exactly one active user exists and has passkeys, the login page can open that user's passkey prompt directly.
- **Auth Upload & Seed**:
  - Upload canonical auth (requires a configured, reachable runner and a positive live verdict): `POST /admin/auth/upload`.
  - Generate one-time seed command: `POST /admin/auth/seed-command`; body `engine` selects what the script uploads: Codex `~/.codex/auth.json`, Claude `~/.claude/.credentials.json`, and for Grok and Kimi Code a dedicated device login made in a throwaway home. The scripts normalize plain credential files and print server validation errors on upload failure.
  - Seed token TTL: `AUTH_SEED_TOKEN_TTL_SECONDS` (default `900`, fallback if invalid/<=0).
- **Fleet configuration endpoints**, by the page that has them:
  - **Settings → Hosts**: *DNS name check* (`GET/POST /admin/reverse-dns`) and removing
    inactive hosts (prune policy, below). `GET/POST /admin/insecure-approval` has no switch
    in the console: the server stores the flag, but nothing reads it.
  - **Engines**: silent start of Codex `GET/POST /admin/cdx-silent` and the fleet
    version of each engine.
  - **Usage limits**: quota mode (below).
  - Projects module: `GET/POST /admin/projects/state`. Enabling it also publishes the managed `coco` skill with embedded toolkit/help through MCP `skill://coco`; disabling it withdraws that managed skill from the MCP resource list.
  - Quota mode: `GET/POST /admin/quota-mode`.
    - `hard_fail` boolean (default `true`).
    - `limit_percent` normalized to `50..100` (default `95`).
    - Both apply to hosts and to server-side runs (gateways, Chatty, AI assist, judges).
    - `week_partition` one of `off|5|7` (stored as `0|5|7`, default `0`).
  - Prune policy: `POST /admin/prune-policy` (`inactivity_days` clamped `0..60`); `POST /admin/prune-policy/preview` counts the hosts a shorter window would remove, and the console asks with it first.
  - Fleet codex version lock: `POST /admin/codex-version` (`latest|auto` clears lock, or strict `x.y.z`).
  - Fleet versions and newest releases: `GET /admin/versions`. Version refresh: `POST /admin/versions/check`.
- **Runner**:
  - Status: `GET /admin/runner` (enabled/url/base/timeout, last check/ok/fail, state, boot id, 24h counts, last validation/store log, canonical auth metadata).
  - Manual run: `POST /admin/runner/run` for Codex, `run-claude`, `run-grok` and `run-kimi` for the others (no body fields; runs the canonical verification pipeline and reports `verdict` / `applied` / digests).
- **Activity**: `GET /admin/logs` (`limit`, repository clamps to `1..500`).
- **Content Sync Surfaces**:
  - Skills: `GET /admin/skills`, `GET /admin/skills/{slug}`, `POST /admin/skills/generate`, `POST /admin/skills/store`, `DELETE /admin/skills/{slug}`. `POST /admin/skills/generate` uses the runner plus canonical auth to draft a skill into the editor, but it never persists anything until `store` runs. When Projects is enabled, the managed `coco` skill appears here as read-only and cannot be overwritten/deleted directly.
  - Projects: `GET /admin/projects`, `POST /admin/projects`, `DELETE /admin/projects/{slug}`, `GET /admin/projects/{slug}`, `POST /admin/projects/{slug}/about`, `POST /admin/projects/{slug}/roster`, `GET /admin/projects/{slug}/changes`, note/todo/file/feedback subroutes, and `GET/POST /admin/projects/state`.
  - AGENTS docs: `GET /admin/agents`, `POST /admin/agents/store`, `POST /admin/agents/serve`, `DELETE /admin/agents/versions/{id}`.
  - Config builder: `GET /admin/config`, `POST /admin/config/render`, `POST /admin/config/store`.
  - Memory list and map: `GET /admin/memories/graph` with scope/search/tag/host/project/engine filters plus filter-bound opaque cursor pagination (500 records by default, 2,000 maximum). It omits full bodies and returns stable nodes, explicit relationship edges, facets, totals, and truncation metadata.
  - Unified memory lifecycle: `GET /admin/memories/{scope}/{recordId}`, `POST /admin/memories/{scope}`, `PATCH|DELETE /admin/memories/{scope}/{recordId}`, and `POST /admin/memories/shared/{recordId}/append`, where `scope` is `host`, `project`, or `shared`. Detail returns the full-state ETag in JSON and the HTTP `ETag` header; PATCH and DELETE accept `expected_etag` (or `If-Match`) and return `409 memory_conflict` with `current_etag` when stale. Keys/slugs and host/project ownership cannot be changed after creation.
  - Memory activity: `GET /admin/memories/audit?node_id=...` normalizes body-free admin logs, project events, and shared revision metadata. It is retention-bound operational history, not immutable compliance history and not a restore source.
- **Toasts**:
  - Manual toast endpoint: `POST /admin/toasts` (admin-auth protected, no role gate).
  - Automatic auth toasts are emitted from log actions:
    - `auth.retrieve` => `CDX authorized` (success).
    - `auth.denied` / `auth.insecure.denied` => `CDX refused` (warn/error).

## Common Workflows
- **Bring up a new installation**: `bin/install.sh` on the Docker host until it prints `READY`, then open `/admin/setup` (the installer's closing message links it; with the owner already created it starts at Engines) and walk the wizard. The two block-until-green steps are infrastructure and the owner claim; the rest can be skipped and resumed from the notice on the Overview.
- **Onboard host**: `POST /admin/hosts/register` -> run returned installer command. For disposable VMs, use `POST /admin/hosts/quick-register` or **Quick VM** in the menu beside **Add host**.
- **Rotate canonical auth**: `POST /admin/auth/upload` (requires positive live runner validation).
- **Seed canonical auth from local machine**: `POST /admin/auth/seed-command` with `engine` -> execute generated `curl | bash`. In the console: **Accounts → Add account → One-time command**.
- **Recover a locked-out admin who lost all passkeys**: no equivalent currently shipped — passkey rows must be removed manually from the `admin_passkeys` table.
- **Enable shared project coordination**: `POST /admin/projects/state` with `{"enabled":true}`.
- **Create a shared project**: `POST /admin/projects` with `slug`, optional `about`, and optional `roster_markdown`.
- **Open access for an untrusted host**: `POST /admin/hosts/{id}/insecure/enable` with `duration_minutes`.
- **Force runner validation now**: `POST /admin/runner/run` for Codex, `run-claude`, `run-grok` or `run-kimi` for the others.
- **Freeze/unfreeze fleet codex version**: `POST /admin/codex-version` with `selection` (`latest` or pinned semver).
- **Manage memory lifecycle**: under **Library → Memories** create a memory in the
  intended scope, then open it to edit, append or delete. Shared append is the
  concurrency-safe operation for adding content; PATCH/DELETE conflicts require
  reloading the latest ETag before retrying.

## Notes & Gotchas
- **A fresh install has no `client_config_documents` row, and that silently disables every managed feature.** With no row for the engine, `host-agents.ts` reports `config_missing` and resolves skills, memory, projects and secrets to disabled *before their own switches are read* — so enabling Projects on a brand-new install provably does nothing. (Codex is the strict case: a missing Codex row is `config_missing` outright, while Claude falls back to an empty settings object.) `POST /admin/model-defaults/:engine` (and the `/admin/config/store` / `/admin/claude/config/store` writers) create that row, while the matching `GET` cheerfully returns a default that was never persisted, which is how a console can look configured while every managed feature is dark. The wizard's Fleet defaults step therefore has no **Skip** and saves codex defaults whatever way somebody leaves it (the catalog defaults if nothing was changed), also when no engine was chosen: it is MCP activation, not credentials. Outside the wizard, saving a default model under **Engines → Codex** creates that row — `ModelDefaultsService.set(engine, …)` is per-engine, so saving only Claude defaults leaves Codex hosts in `config_missing`.
- `setup_complete` on `GET /admin/setup/status` means `criticalComplete && ownerCreated` only. It is true from step two of nine and says nothing about whether the operator finished the wizard; `wizard.completed_at` / `wizard.dismissed_at` are the flags for that.
- Installer tokens are single-use and expire after a TTL fixed at `1800` seconds in `api/src/services/host-management.ts`; it is a constant, not an env knob.
- Insecure host registration opens an initial window:
  - Initial open window defaults to `30` minutes.
  - Stored sliding window defaults to `10` minutes unless `duration_minutes` is provided.
- Insecure window refresh is applied on non-store checks (`/auth` retrieve path, `/host/lane`), not on plain `/auth` store and not on `/mcp`.
- The access request queue is not gated on websocket presence; there is no such heartbeat window. `GET /admin/insecure-approvals/pending` lists the queue to any admin; the stored `insecure_approval_enabled` flag that `GET /admin/overview` reports changes nothing about it.
- The console reads the queue from `GET /admin/insecure-approvals/pending` on load and after a reconnect, so a pending request shows up even if its live event was missed. The event is `insecure.requested`; there is no `auth.insecure.pending`. The beep is best-effort: a browser may refuse sound in a tab nobody has clicked in yet.
- The Projects module is native to Iris: `/admin/projects` lists the
  projects and holds the module switches under **Project settings**, and each project
  opens on its own page `/admin/projects/<slug>`. The managed `coco` skill is derived from
  the module state instead of being edited like a normal skill, doubles as the CoCo
  toolkit and help document, and tells operators to keep shared CoCo handoffs in Projects
  rather than in host-scoped MCP memories.
- Deleting a memory is hard and permanent in every scope. There is no trash, restore,
  revision-body diff, or rollback action; the confirmation dialog is the final safety
  boundary.
- Admin sign-in is limited per address and account ([Security](SECURITY.md)); other routes are not metered.

### Native engine configuration

Each engine on **Engines** has the row **Native settings**, a JSON editor in the folded
part **Expert** at the end of its page. Use it for current client settings that have no
control of their own. **Validate and preview** checks the complete candidate through the engine
renderer; **Save native settings** also validates before storing. Default model, effort
and the other fleet controls remain authoritative where they own the same setting.
Deprecated or unsupported values produce an actionable validation error instead of
being silently dropped.

The editor keeps your draft when the saved settings change elsewhere, and saving stays
off until you take over the current values with **Undo changes**. Copy the draft first
if you still need it. Changes made with the model and effort controls are preserved, and
the store checks the fetched configuration revision to prevent races. Empty `{}` removes
native overrides. Viewing and previewing need `content.read`, saving needs
`content.manage`.

The rows for Claude (permission mode, rules, environment, hooks, status line) store only
the values you edited and preserve native settings, unknown siblings and independent
changes. Hooks with extra types or options stay as they are on every save; change them in
the native settings or through the API.
