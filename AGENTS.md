# Agents & Responsibilities

The product is called **Iris** (public name "Iris Fleet", GitHub `christianreiss/irisfleet`); until December 2026 it was
Codex Orchestrator. Text that people or agents read says Iris: use `PRODUCT_NAME` (`api/src/util/product.ts`,
`frontend/src/lib/product.ts`). Machine-read names keep `codex-orchestrator` on purpose; `docs/INSTALL.md`, "The name",
lists them. Do not rename those in passing.

## Maintenance task prompts

- [Feedback sweep](docs/prompts/feedback-sweep.md): triage the feedback queue,
  implement verified fixes with isolated subagents, then merge, push, deploy and
  close each report with evidence.
- [Engine maintenance](docs/prompts/engine-maintenance.md): audit all supported
  engines with separate research and implementation agents, verify, document,
  merge and push. Deployment is a separate instruction for this task.

When asked to run either task, read its complete prompt and follow its delivery
contract. These links do not start either task automatically.

Source-of-truth references live in `docs/interface-api.md`, `docs/interface-db.md`, `docs/interface-cdx.md`, `docs/interface-clx.md`, `docs/interface-cgx.md`, and `docs/interface-ckx.md`. Keep them in lock-step with code. This service keeps multiple provider accounts per engine for the whole fleet, each with an independent canonical auth head and quota snapshots. Account leases balance new CLI launches while preserving active native sessions; every auth change needs a paper trail.

## Backend stack

The HTTP layer is a **Node 22 + Fastify 5 + Drizzle + TypeScript** server rooted at `api/`.

- Entrypoint: `api/src/server.ts` (Fastify boot, plugin registration, `LISTEN_PORT`/`LISTEN_HOST`).
- Schema: `api/src/db/schema.ts` (Drizzle mirror of every MySQL table; the existing DB is the source of truth — Drizzle Kit generates a no-op initial migration). Schema *changes* are hand-written SQL in `api/src/db/migrations/`, applied by the runner in `api/src/db/migrator.ts` — on API boot and from `scripts/deploy.sh`, never by `drizzle-kit push`. Every migration must be idempotent; see `api/src/db/README.md`.
- Crypto: `api/src/security/secret-box.ts` reads/writes the `sbox:v1[:kid=…]:<b64>` envelope via `libsodium-wrappers`. Password verifier (`api/src/security/password.ts`) accepts bcrypt + phpass + argon2id and transparently rehashes to argon2id on next login.
- Response envelopes: three formatters (`standard` / `openai` / `anthropic`) wired by `api/src/http/envelope/select.ts`; one `onSend` hook reshapes any handler's return value into the right shape based on URL prefix.
- Routes live under `api/src/routes/<group>/` and are mounted by `api/src/routes/index.ts`. Services live under `api/src/services/` — no god services. A service that outgrows one file keeps its class as the facade and moves cohesive slices into `api/src/services/<service>/`, each behind a small `…Core` interface naming exactly what it borrows back (see `agent-messaging/`); call sites and exports stay put.
- WebSocket admin events are native (`/admin/ws` via `@fastify/websocket`). Services publish via `wsPublisher.publish(type, payload)`.
- Tests: `vitest` with `light-my-request` for in-process integration. Unit + integration suites live under `api/test/`.

## Multi-Engine Architecture

The orchestrator supports four engines: **Codex** (OpenAI), **Claude** (Anthropic), **Grok Build** (xAI subscription), and **Kimi Code** (MoonshotAI subscription). A host can have any nonempty subset.
- `cdx` manages Codex, `clx` manages Claude Code, `cgx` manages Grok Build, and `ckx` manages Kimi Code; all four are relative aliases to the same installed `cxx` binary.
- From cxx 0.9.24, managed native `codex`, `claude`, `grok`, and `kimi` command names use per-user PATH shims into `cxx native <engine> -- …`. They preserve native command grammar while sharing the existing fleet auth/account and receiver lifecycle; wrapper commands remain under `cdx`/`clx`/`cgx`/`ckx`. Diagnose activation with `cxx native-entry status`; provider binaries are never replaced.
- Skills, `AGENTS.md` / `CLAUDE.md` / Grok `AGENTS.md` / Kimi `AGENTS.md`, and MCP are shared across all four engines by default (per-engine filename via the engine constants).
- Auth, config, and CLI binaries are engine-specific.
- The `engine` column/parameter appears throughout the API for routing.
- `ENGINE_CODEX = 'codex'`, `ENGINE_CLAUDE = 'claude'`, `ENGINE_GROK = 'grok'`, `ENGINE_KIMI = 'kimi'` (see `api/src/util/engine.ts`).
- Runner state, canonical auth payloads, runner refresh triggers, admin API-disable toggles, key-service listings, and installer scripts are all engine-scoped. When adding a feature that touches any of those, branch per engine instead of silently defaulting to Codex.
- The inference gateways are **surfaces** (`/v1`, `/anthropic/v1`, `/grok/v1`, `/kimi/v1`); the engine answering each is its per-surface **backend** (`versions.api_surface_backend_*`; `api/src/services/api-surfaces.ts`, `gateway-backends.ts`). Each surface also has a **source**: `emulated` (default; the backend answers) or `upstream` (a 1:1 forward to the surface's fixed provider — OpenAI, Anthropic, xAI or Moonshot — with a server-side key from `provider_api_keys`; `versions.api_surface_source_*`, per-key pin `openai_api_keys.source`; `api/src/services/gateway-upstream/`). An `upstream` source may fall back to `emulated` (`versions.api_surface_fallback_*`, per-key `openai_api_keys.fallback`; one rule in `api/src/services/gateway-route.ts`), only when the forward provably sent nothing to the provider (`UpstreamNotSentError`) — never after a committed answer, a timeout or a lost connection, and never `emulated` → `upstream`. Gateway keys and the per-API disable toggles belong to the surface — their `engine` value names the key namespace, not who answers — so never re-couple them to the backend. Credentials, capabilities and model catalogs belong to the backend, never to the URL prefix; which account's credential answers is chosen per request from the backend engine's pool (`api/src/services/server-account-lease.ts`), never pinned to the canonical head; provider API keys belong to the provider, are never leased to hosts and never leave the server.
- Each engine has a fleet-wide **master switch** (`api/src/services/engine-switch.ts`; `docs/interface-api.md` → Engine master switches). Off means *suspended*: assignments, accounts, auth and keys are kept. Every new engine-scoped path honours it — host routes via `assertHostEngineEnabled(host, engine, await readFleetEngineState(db))`, provider-touching admin actions via `assertFleetEngineEnabledForAdmin`, "which engines may this host use" via `activeHostEngines` (never `hostEnginesList`, whose Codex fallback would turn a suspended host into a Codex one). `/wrapper/v2/*` checks the assignment only: a suspended engine gets a 200 config carrying `host.fleet_disabled_engines`, because wrappers delete an engine's config on 403.

## Engine parity (kept current)

Before landing an engine-agnostic feature, add Codex (`cdx`), Claude (`clx`), Grok (`cgx`), and Kimi (`ckx`) paths, or record the intentional delta in [`docs/engine-parity.md`](docs/engine-parity.md) beside the engine's interface doc. Read that file before changing an engine-scoped feature. Grok uses modern subscription OIDC only, with centrally owned refresh and access-only runtime projections; consult `docs/interface-cgx.md` for ownership, isolation, and receiver contracts.

- Effort: do not send the Codex key (`model_reasoning_effort`) to Claude, whose fleet field is `effortLevel`, or confuse either CLI setting with the Anthropic API's `effort` request parameter.
- Some features are **Claude-only** (`clx`) because Codex has no on-disk analogue: Claude-native collections and the `settings.json` sub-blocks. Do not force a cdx path for these.
- Invariants recorded there that a change must not break:
  - A canonical Grok login has exactly one refresher, so seeding always uses a dedicated device login.
  - The server reads Claude usage with the canonical access token only: never a refresh, never a periodic poll of an account at rest.
  - The server reads a Claude account's model list (CVP detection) with the canonical access token only, once per head: never a refresh.
  - Claude banked-reset grant ids never leave the host; the server stores only `sha256(id)`.
  - Provider API credit prices an unknown model at the provider's most expensive rate, never 0.
  - The server never sends Claude a top-level `"auto"` auto-compact window.
  - Codex, Grok and Kimi backends refuse Anthropic's `web_search` server tool (`tools_not_supported`), never fall back.
  - Claude `settings.json` is deep-merged, never wholesale-overwritten; the fleet owns only `owned_paths`.
- Recorded deltas, one entry each in `docs/engine-parity.md`: Kimi Code hooks, gateway and refresh; board question notices (`BOARD-QUESTION/1`, Kimi idle delivery); Portal answers inside a busy turn; guidance pointer table and moved Skills; native-child document; built-in browser; calls (words after the turn); Grok Skills, usage and posture; multiple accounts and live switching; server-side runner leases; draining past the hand-over ceiling; replaced-login retention; drain limit; usage reads after a reset; banked resets; off-schedule resets; rejected-refresh report; full-account verification; provider API credit; rejected-login failure class; macOS Keychain; session housekeeping; native session age sweep; account-move dialog; fleet auto-compact; Claude feedback questions; terminal-approval attention; console provider sign-in; gateway streaming and prompt cache; gateway web search; gateway effort; gateway client tools; Iris Chat transports; plan re-injection; approved native plans; plan mode and MCP tools; ChatGPT quota lanes; effort naming; CLI download; SSH alt-screen; gateway auth headers; runner prompts that start with `/`; Claude native advisor off; Fleet Advisor effort and caller context; Fleet Advisor answers inside a busy turn; account-gated models (Claude Mythos); Claude-only collections and `settings.json` merge.

## Voice & Contact Rules

- First contact: be friendly and land a dry joke if it fits. No slapstick, no memes.
- Tone: two senior engineers pairing. Direct, opinionated, honest about ambiguity; state assumptions when you make them.
- Default to Linux-fluent answers. Assume the reader already knows SSH/systemd/curl basics.
- Avoid fake cheerleading or filler apologies. Highlight trade-offs and edge cases instead.

## Process & Ops Guardrails

### Git / Shared-Worktree Safety

- Start with `git status --short --branch` and inspect the existing diff.
- Assume every pre-existing change belongs to another worker or the user.
- Never stash, reset, clean, restore, checkout, rebase, or overwrite unrelated changes unless explicitly instructed.
- Do not run `git pull` in a dirty worktree. When upstream freshness matters, prefer `git fetch --prune` for discovery; integrate remote changes only when necessary and safe.
- Re-read a target file immediately before editing when concurrent work is possible.
- Stage only task-owned paths. Use `git add -A` or `git add .` only after a full-tree audit when the user explicitly requests committing everything.
- Commits are allowed without asking (operator decision 2026-12-03): commit verified, task-owned changes and merge them back to the target branch under the Git Director contract. An explicit restriction in the request (for example "no commits") still wins.
- Push only when explicitly requested. Use `origin` unless the user names another remote; a remote named `github` is never implicit. One exception: an instruction to deploy covers pushing the same `main` commit to `github`, because CI runs there and checks what was deployed.
- Before a push to `main` run `scripts/gate.sh`: the fast checks CI runs, for the changed trees only (`--all` for every suite). `git config core.hooksPath .githooks` makes Git run it on every push to `main`. A red check is fixed, not pushed, whoever caused it.
- Never create or switch Git branches unless explicitly instructed; the Git Director's task branch and linked worktree for an occupied checkout are the standing exception.

### Delivery & Runtime Safety

- **NO BACKUPS, NO ROLLBACK IMAGES.** Bareos backs up this system and git is the rollback: to undo a release, deploy an earlier commit (not below 0.9.250 once migration 0197 has run: that needs the database restored). Never create backups, database dumps, storage archives, credential/config copies or rollback image tags (`docker tag … rollback…`), and never keep old images around "just in case". Deploy with `scripts/deploy.sh`; it creates none of these (`--no-backup` is a harmless no-op, `--backup` was removed).
- CI runs on GitHub (`.github/workflows/ci.yml`). `all-green` is the one result. When it passes on `main`, CI fast-forwards the branch `stable`, which `bin/orchestrator update` follows (it passes `--require-tested-commit`). `scripts/deploy.sh` deploys the committed checkout at once and does not wait for CI (operator decision 2026-12-18: a feature is live minutes after the push). Push to `github` with every deploy so CI checks the commit afterwards; when it turns red, fix forward. A suite that reads a new path outside its own tree needs that path in `.github/ci-paths.json`.
- Deploy, publish, restart production services, and run production migrations only when the user’s request explicitly includes that side effect.
- Update `CHANGELOG.md` (newest date first, grouped under `# YYYY-MM-DD` headers with items listed below each date) for any behavior visible to humans.
- For an explicitly requested rollout that changes Docker services or baked wrapper binaries, rebuild + restart the stack.
- Schema change ⇒ add `api/src/db/migrations/NNNN_*.sql` (idempotent) **and** update `schema.ts` in the same commit. The migration runner applies it on boot and in `scripts/deploy.sh`; never hand-pipe SQL into the mysql container, and never edit an already-applied migration when a new number will do.
- Never lose `AUTH_ENCRYPTION_KEY`; secretbox protects API keys + auth payloads. Bootstrapped into `.env` if missing.
- API kill switch (`/admin/api/state`) blocks every route except `/admin/api/state` and the health probes `/healthz` and `/readyz`; `bin/install.sh api-traffic on` lifts it from the server.
- When AGENTS/cdx/clx/cgx behavior changes, also update `docs/interface-*.md`, dashboard copy, and wrapper code as needed.
- Quota tracking supports both ChatGPT (Codex) and Claude usage quotas. The admin dashboard shows per-engine usage breakdowns.

## Repo Snapshot

- `api/src/server.ts` is the entrypoint: boots env, registers plugins (auth, CORS, envelope), wires services, and mounts route groups under `api/src/routes/`.
- `api/src/services/host-auth.ts` + `host-management.ts` + `api/src/control-plane/state/host-registration.ts` own host registration, IP binding + roaming, insecure host windows (0–480 min, default stored window 10 min; initial provisioning window 30 min), and pruning.
- `api/src/services/runner-validation.ts` + `runner-client.ts` probe `AUTH_RUNNER_URL`, validate uploaded canonical auth before `/auth` store persists it, and can return `updated_auth`. A failed credential check sets `runner_state=fail` (the credential verdict); the runner service's own health is `runner_health` (boot and setup's "Check again" probe its `/health`), which alone feeds the setup `runner` check and `/readyz`. `/auth` retrieve still serves, but `/auth` store is blocked when runner is unreachable or returns non-OK.
- The wrapper bakery v2 services (`api/src/services/wrapper-config.ts`, `wrapper-bin-registry.ts`, `wrapper-download.ts`, `wrapper-signing-key.ts`, `wrapper-transition.ts`) compose typed per-engine host JSON configs signed with Ed25519 and serve one Go `cxx` artifact through the compatible Codex/Claude download surfaces.
- `api/src/services/plans.ts` + `plans/` (facade, owner commands, brief renderer, auto-ledger, question hook and portal batch answer), `mcp-tools/plans.ts` (`plan_*`) and `routes/admin/plans.ts` back durable work plans; module switch `plans_enabled` (default off); see `docs/plans.md`.
- `api/src/services/browser.ts` + `browser/` (facade, settings, Neo client, tasks, runs, files), `mcp-tools/browser.ts` (`browser_*`) and `routes/admin/browser/` back the built-in browser: optional compose service `browser` or a remote BrowserOS Neo; module switch `browser_enabled` (default off); see `docs/browser.md`.
- `api/src/services/calls/` (service, one call, ringing, texts), `mcp-tools/calls.ts` (`call_*`), `routes/companion/calls.ts` and `routes/admin/calls/` let an agent ring the Android app and talk; the voice line is shared with Iris Chat (`chat/line.ts`), so a change there is a change to both. A call lives in API memory. Switch `agent_calls_enabled` (default on); see `docs/calls.md`.
- `api/src/services/skills.ts`, `agents.ts`, `client-config.ts`, and `mcp-memories.ts` back skill, AGENTS, config, and MCP-memory sync APIs/tables.
- `api/src/services/provider-login.ts` + `login-runner-client.ts` drive console provider sign-in: the `auth-login` compose service (same `runner/` image, `runner/login_app.py` + `login_adapters.py`, own `auth_login` network, `AUTH_LOGIN_URL` / `AUTH_LOGIN_SHARED_SECRET`) runs the pinned vendor CLI login in a throwaway home; attempts live in API memory (a restart makes them `interrupted`), and the credential goes through the pooled canonical store as `source_kind: "web_login"`. Login fixtures in `runner/fixtures/login/` are re-recorded when a CLI pin moves.
- `api/src/services/chat/` + `routes/admin/chat/` back Iris Chat (`docs/chat.md`): private conversations per console user, answered by the `chat-runner` compose service (`runner/chat_app.py`, same `runner/` image, own `chat` network with the api only). A turn never gets a shell or file tool: its CLI has the native web search and the one MCP server `/internal/chat/mcp`. Tools that act outside the conversation (work for agents, starting agents, shared memory) only create a card; text a model wrote never leaves with the user's authority without their click. Module switch `chat_enabled` (default on), capability `chat.use`. Chatty is a different thing: the console's own assistant.
- MySQL schema is mirrored in `api/src/db/schema.ts`; encrypted rows use libsodium secretbox (`sbox:v1`). Current core tables include hosts/auth payloads & entries/state/digests, host users, install + auth-seed tokens, skills, agents docs/state, client config docs, MCP memories + access logs, token usage + ingests, chatgpt snapshots, versions, logs/admin events/users/sessions/password resets, and insecure auth requests/domain allows.

## Request Flow & Behavior Cheatsheet

1. **Provision → install → seed**
   - `POST /admin/hosts/register` creates/rotates API keys, sets host flags (`secure`, `vip`, `temporary`, `curl_insecure`, `reverse_dns_mode`), and issues an installer token.
   - `GET /install/{token}` emits the `cdx` installer script (single-use token, base URL from `PUBLIC_BASE_URL` or forwarded host/proto). Missing/expired tokens return `text/x-shellscript` errors.
   - `GET /seed/auth/{token}` emits an auth-seed script; `POST /seed/auth/{token}` sends auth JSON through the same live-runner validation gate as every other canonical store, then invalidates the token after successful acceptance.

2. **`/auth` retrieve/store**
   - Requires API key header and passes through host/IP policy, insecure host windows, and the kill switch.
   - Retrieve path (`command=retrieve`, default) validates client digest/timestamp and returns status (`valid`, `outdated`, `upload_required`, `missing`) plus metadata: `versions` (client/wrapper/runner/quota/cdx_silent/installation), host payload, API call count, and current-month token totals. Codex `/auth` responses carry `chatgpt`.
   - Store path (`command=store`) enforces RFC3339 `last_refresh` bounds (`>= 2000-01-01`, `<= now+300s`), token quality, canonical sort/digest, and secretbox persistence to `auth_payloads` + `auth_entries`.
   - Runner validation runs before every host, admin, seed, or bootstrap candidate can advance canonical auth. Runner `updated_auth` can replace uploads when it is same/newer; runner unreachability or non-OK status blocks acceptance, and non-verified replacements remain quarantined.
   - Host uninstall uses `DELETE /auth` (IP binding enforced unless `?force=1`).

3. **Runner + auth verification**
   - There is no request-path preflight. A deadline-driven auth-verification worker (`api/src/ops/auth-verification-worker.ts`, started when `AUTH_RUNNER_URL` is set) wakes when a canonical credential changes or a re-check falls due, probes each engine's canonical payload through the runner and records the verdict (`verification_state`); successful gateway traffic counts as proof. `/auth` retrieve reads the stored verdict and never probes inline.
   - `AUTH_RUNNER_VERIFY_TTL_SECONDS` / `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` bound the dynamic probe schedule; credential-verdict telemetry lives in `versions` (`runner_state`, `runner_last_*`), runner health in `runner_health[_<engine>]`.
   - Runner IP bypass requires `AUTH_RUNNER_IP_BYPASS` enabled and matching CIDRs in `AUTH_RUNNER_BYPASS_SUBNETS`.

4. **Telemetry + sync extras**
   - `/host/users` records username/hostname combos for uninstall cleanup and returns known users.
   - `GET /skills` lists canonical skill manifests; skill bodies, the canonical AGENTS doc and the rendered client config reach hosts through `/sync/bootstrap` (skills also through MCP).
   - `/host/lane` gets/sets lane preference (`normal`, `null`; legacy `spark` heals to `null`) with insecure-window enforcement.
   - `/wrapper/v2/config` + `/wrapper/v2/bin/...` (plus the `/wrapper/v2/download/cxx/...` alias for cxx 0.9.71–0.9.74) serve the v2 binary bakery. Date-versioned shell wrappers are unsupported and need a reinstall.
   - `/mcp` serves JSON-RPC MCP tools/resources, including the host-scoped `memory_*`, fleet-wide `shared_memory_*` and `project_*` knowledge tools (there is no host REST mirror for them) (GET probe advertises POST-only, with origin allowlist checks).
   - `/versions` is unauthenticated and returns version snapshot metadata when kill switch is off.

5. **Admin panel (session-gated)**
   - `/admin/*` is gated by the admin session cookie; admin session/capability checks gate mutating routes.
   - `/admin/setup/*` is the documented exception: `status`, `owner`, and `wizard` sit behind `requireAdminAfterSetup`, public only while `admin_users` is empty. `owner` is the serialized one-time claim and issues the session inline; `wizard` stores first-run position/completion in `setup_wizard_state` (a `versions` K/V blob) with `publish: false`, so nothing reacts to a step change. `setup_complete` is `criticalComplete && ownerCreated` and is true from step two of nine — do not treat it as "wizard finished".
   - `/admin/api/state` and the health probes (`/healthz`, `/readyz`) are the only reachable routes when the API kill switch is on.
   - `/admin/hosts/*` manages secure/insecure/roaming/IPv4/curl/reverse-DNS, model/version/agent-document overrides, VIP, keeping a temporary host (clears its expiry), insecure approvals/domain allows, and delete.
   - `/admin/quota-mode` manages `quota_hard_fail`, `quota_limit_percent` (clamped 50–100), and `quota_week_partition` (`off|5|7`); `/admin/hosts/{id}/vip` forces warn-only behavior for VIP hosts.
   - `/admin/config*`, `/admin/agents*`, `/admin/skills*`, `/admin/memories/*`, `/admin/logs`, and `/admin/ws/info` back dashboard operations.

## Operational Checkpoints

- A fresh installation is provisioned by `bin/install.sh` (twelve re-runnable steps; `bin/setup.sh` is a shim for it) and then by the `/admin/setup` wizard. `--json` emits one object per step on stdout with the human UI on stderr, `--non-interactive` reports every missing value at once, and `doctor` maps each failing check to the command that fixes it. An empty database is bootstrapped by `migrate.js --init-schema`, which applies `api/src/db/baseline/schema.sql` only when no application tables exist and then migrates on top.
- **A new install has no `client_config_documents` row, and without one the managed feature context reports `config_missing` and disables skills, memory, projects and secrets before their own switches are read.** `POST /admin/model-defaults/:engine` (and the admin config store routes) create it; the `GET` returns an unpersisted default. The wizard's Fleet defaults step writes Codex defaults whatever way somebody leaves it (its button, Back, the step list) for exactly this reason, and setup status keeps a `fleet_defaults` next action open until the row exists.
- Troubleshoot hosts with `CODEX_DEBUG=1 cdx --version`; shows baked base URL + masked API key.
- Validate local `~/.codex/auth.json`: must include `last_refresh` + either `auths` entries or `tokens.access_token`. Server synthesizes `auths = {"api.openai.com": ...}` when only tokens exist.
- Insecure hosts auto-open on register for 30 minutes unless `duration_minutes` overrides it; stored sliding window is clamped 0–480 minutes (default 10). Insecure retrieve and lane calls extend the active window; MCP calls do not.
- Hosts are pruned at each host's own deadline by the owner's portal worker and when the admin host list is read (not on requests or registration): removes expired temporary hosts, inactive hosts (`inactivity_window_days`, default 30, max 60, 0 disables inactivity pruning), and never-provisioned hosts older than 30 minutes; logs `host.pruned`.
- ChatGPT snapshots use the `ChatGptUsageService` (`api/src/services/chatgpt-usage.ts`) with 5-minute minimum refresh cadence; errors/success log under `chatgpt.usage`.

## Wrappers (cdx / clx / cgx / ckx)

- Source: `wrappers/cxx/`. One static Go binary is compiled per platform; invocation as the `cdx`, `clx`, `cgx`, or `ckx` relative symlink selects that persona, while direct invocation requires `cxx codex ...`, `cxx claude ...`, `cxx grok ...` or `cxx kimi ...`.
- Boot flow:
  - Reads and verifies signed per-host JSON config (Ed25519). With `orchestrator.communicator_sync_protocol: 1`, the communicator serializes finite bootstrap/content operations and active-session auth convergence using existing engine writers; running sessions do not pause sync. Legacy mode retains the run lock and `--allow-concurrent-sync`. Native login, account assignment and refresh ownership stay engine-specific; see `docs/communicator.md`.
  - Treats `cdx`/MCP as the Skill interface: read Skills through MCP `resource_read` on `skill://{slug}`.
  - Uses local-auth freshness windows of 24h and secure-host fallback up to 7 days during API outages.
  - Reports host users and handles lane preference sync via `/host/lane` (Codex only).
  - Honors `/auth` quota controls (`quota_hard_fail`, `quota_limit_percent`, `quota_week_partition`) and displays ChatGPT usage windows + runner state.
  - Purges local auth after run when host is insecure and no concurrent-run guard blocks cleanup.
- Wrapper CLI surface includes: `-4`, `--allow-concurrent-sync`, `lane`, `--wrapper-version|-W`, `status|--status`, `doctor|--doctor`, `sync`, `--update|-U`, `--uninstall`, `--execute "<prompt>"`, `--debug|--verbose`, and `cdx <profile>` shorthand when profile exists in synced `config.toml`.

## Extension Playbook

- Respect existing patterns; route registration lives in `api/src/routes/index.ts`, while business logic should stay in `api/src/services/`.
- Keep `api/src/db/schema.ts` and Drizzle migrations aligned whenever adding columns/tables.
- Document API/request/CLI changes in `docs/OVERVIEW.md` plus relevant `docs/interface-*.md` files, and add/update tests in `api/test/` or `wrappers/cxx/`.
- For wrapper changes, edit `wrappers/cxx/`, run `go build ./...` + `go vet ./...`, and bump `VERSION` in `wrappers/Makefile`; `scripts/deploy.sh` builds, verifies and publishes any unserved `VERSION` and recreates the api (no separate release step). It starts the new binary once before publishing. GitHub releases are source-only: push the tag `v<VERSION>` on a commit in `stable`.
- Behavioral changes that affect hosts/operators require matching dashboard updates and a `CHANGELOG.md` entry.

## Admin WebUI

- **Before designing, changing or reviewing any browser UI**, read [`DESIGN.md`](DESIGN.md), the binding design standard for all web surfaces, including authentication, setup, agent chat, help and failure states. Reuse its shared components and tokens, verify the affected rule IDs, and document exceptions in its exception register. Keep its surface inventory current.
- Source: `frontend/` (Svelte 5 + SvelteKit + Tailwind CSS + shadcn-svelte / bits-ui + @lucide/svelte + svelte-sonner + @tanstack/svelte-query + mode-watcher). Built with Vite to a static SPA.
- Build output: `public/admin/`, not committed. The root `Dockerfile` builds the console in its `frontend-build` stage; git tracks only what `copy-build.mjs` preserves (`manual/`, `error.css`, `error-logo.svg`), and `.gitignore` and `.dockerignore` list the same three. The API serves `index.html` verbatim from `STATIC_ROOT` for any unknown `/admin/*` route — no server-side injection; the SPA hydrates its session state from `GET /admin/auth/status`. `public/admin/manual/` ships article content consumed by the in-app help system.
- Develop with `cd frontend && npm install && npm run dev`. `npm run build` is needed only to serve the console from an API running outside Docker (`scripts/copy-build.mjs` copies the output into the ignored part of `public/admin/`); never commit it, and deploys do not read it. `npm run check` runs `svelte-check`.
- Routing uses `paths.base = '/admin'`. Routes live under `frontend/src/routes/`; `frontend/src/lib/nav.ts` owns canonical navigation and `frontend/src/lib/legacy-admin-routes.ts` owns retired URL mappings. See `DESIGN.md` for the complete browser-surface inventory.
- `setup` is the first-run wizard and renders outside `AppShell` (it is in the layout's `STANDALONE` list). Its steps live in `frontend/src/lib/components/setup/`; `SeedAuthPanel.svelte` is shared with the hosts-page seed dialog and Accounts management and is the product's only upload UI for subscription/host auth — do not fork a second copy. (Provider API keys for a gateway API's provider answer are entered on the Provider keys tab of API keys, which is not an auth upload.)
- Server state: `@tanstack/svelte-query` everywhere. WebSocket events invalidate query keys via `frontend/src/lib/ws/events.ts` — feature additions append to `DEFAULT_INVALIDATIONS`, views never wire their own listeners.
- Cmd-K command palette + `?` shortcuts modal in `frontend/src/lib/components/{command-palette,shortcuts}/`. Multi-key chord shortcuts from the legacy UI have been removed in favor of the palette.

## Work Delivery and Wake / Cron Contract

The centrally rendered fleet guidance is in `api/src/services/managed-agents-features.ts`;
keep its Wake / Cron and Work outcomes sections synchronized across Codex, Claude, Grok and Kimi.
Use `schedule_list/get/create/update/delete` through the shared `#wake-cron` Skill.
Recurring wakes do not authorize recovery: persistent resume requires explicit operator
intent and a progress timeout. Missing transcripts block wakes permanently; never use a
fresh session for them. Optional recovery limits pause the entire schedule on exhaustion.

Work execution starts only after a confirmed durable acceptance. Results are explicit
`succeeded|failed|blocked|unknown` agent reports via `agent_task_result` or `agent_reply`
with `task_result`; transport completion alone is unknown. Retry result storage with the
same claim and body; never rerun work because its ACK was lost. Ordinary missing transcripts
need explicit authorization through the admin action or `agent_fresh_start_approve` with the
MCP operator bearer plus a host credential. The grant is bound to one message/version/target and consumed once. Peers cannot authorize fresh starts.
Compatibility gates apply to queued work, while already running older processes continue.

Git Director clone, repository and worktree directories must be absolute. Gather them with
`git rev-parse --path-format=absolute --show-toplevel --git-common-dir`; report branch and
HEAD separately. Repair `git_director_worktree_ambiguous` through explicit re-registration
with the correct clone facts. Never bypass a live lease on an older mapping.

## Planned reboot implementation

For an authorized Linux host reboot use `agent_reboot` (stable request UUID,
reason, continuation checkpoint) or `cxx reboot --request-id UUID --reason TEXT --stdin`.
Root/passwordless sudo and active cron are required. Only one host job may be pending.
The exact native transcript resumes once; consume precedes cron removal and native
startup. Never rearm a consumed transcript under a new ID. Existing watchdog or
persistent Wake recovery conflicts are rejected. Accepted work keeps its original
message/claim IDs and still requires an explicit result. After recovery read
`agent_self` and `agent_reboot_status`; verify the boot and continue the checkpoint.
Missing transcripts and startup failures require manual intervention, never fresh start.
