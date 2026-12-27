---
title: Architecture at a glance
section: Orientation
order: 20
summary: The moving parts of the orchestrator: request lifecycle, layers, the runner sidecar, wrappers, the admin websocket and the database.
tags: [getting-started]
sources: api/src/server.ts, api/src/routes/index.ts, api/src/routes/admin/pages/static.ts, api/src/http/plugins/capabilities.ts, api/src/security/route-capabilities.ts, api/src/ops/agent-transfers-worker.ts, api/src/services/host-auth.ts, api/src/services/host-management.ts, api/src/services/wrapper-config.ts, api/src/services/wrapper-signing-key.ts, api/src/services/runner-validation.ts, api/src/services/runner-client.ts, api/src/services/canonical-auth-store.ts, api/src/services/runner-proxy.ts, api/src/ops/auth-verification-worker.ts, api/src/ops/setup-signing-key.ts, api/src/services/mcp-server.ts, api/src/ws/server.ts, api/src/ws/publisher.ts, api/src/db/schema.ts, api/src/env.ts, bin/install.sh, docker-compose.yml, runner/app.py, wrappers/cxx
---

Orchestrator is a Node 22 + Fastify 5 + TypeScript HTTP service backed by MySQL 8.4 through Drizzle ORM. The HTTP entry point is `api/src/server.ts`; routes live under `api/src/routes/<group>/*.ts` and are mounted by `api/src/routes/index.ts`. Domain logic lives in plain TypeScript services under `api/src/services/`. A Python FastAPI auth-runner sidecar talks to OpenAI / Anthropic / xAI / Moonshot on the orchestrator's behalf. Hosts install one Go `cxx` wrapper and expose the enabled Codex/Claude/Grok/Kimi personas through relative `cdx` / `clx` / `cgx` / `ckx` aliases (see [Grok Build](cgx) and [Kimi Code](ckx)).

## Request lifecycle

1. TLS termination is optional. Caddy is included in the compose file but is guarded by `profiles: ["caddy"]` and is **not** started by a plain `docker compose up`.
2. Every request enters Fastify in `api/src/server.ts`. The plugin order is fixed:
   1. `cookie` (`@fastify/cookie`, `onRequest` hook)
   2. `corsPlugin`
   3. `multipart` (`@fastify/multipart`, 16 MB file-size limit)
   4. `requestIdPlugin`
   5. `makeClientIpPlugin`
   6. `makeAuthHostPlugin`
   7. `makeAuthAdminPlugin`
   8. `makeCapabilitiesPlugin` — must precede route registration: its `onRoute` hook attaches the capability guard named by `api/src/security/route-capabilities.ts` to every `/admin/*` route as it is added, and throws at `onReady` if any governed route has no inventory entry
   9. `envelopePlugin` (registered last — catches errors from all plugins above)

   Plugins live in `api/src/http/plugins/`. `db`, `env`, and `keyring` are decorated onto the Fastify instance during boot.
3. `registerAllRoutes` in `api/src/routes/index.ts` wires the host-facing API, MCP, wrapper-v2, OpenAI- and Anthropic-compatible APIs, the OpenAI-shaped Grok gateway (`/grok/v1/*`), and the full admin surface. Each route group registers its handlers; admin routes attach `app.requireAdmin` as a preHandler (authentication), and the capabilities plugin adds the role check (authorization) — see [People and roles](/admin/manual/roles).
4. After routes, `server.ts` starts the in-process background workers from `api/src/ops/`: auth verification and auth retention, the Matt Pocock skills source, the agent portal, agent messaging, the insecure fleet window, and the file-transfer sweeper.
5. Admin HTML page navigations (`/admin/*` with `Accept: text/html`) are caught by `adminSpaHtmlPreHandler` in `api/src/routes/admin/pages/static.ts`, which returns the SvelteKit `index.html` shell. The SPA then hydrates by calling `GET /admin/auth/status`; there is no server-rendered session bootstrap.

## Layers

- **Routes** — `api/src/routes/<group>/*.ts`. Thin Fastify handlers that parse input, call services, and reply. The envelope plugin shapes errors based on URL prefix (`/anthropic/v1/*` Anthropic-style, `/v1/*` and `/grok/v1/*` OpenAI-style, everything else the canonical `{ "status": "error", "message": … }` shape).
- **Services** — `api/src/services/*.ts`. Where business rules live: `host-auth.ts` (auth distribution + handshake), `host-management.ts` (registration, mutations, insecure windows), `runner-client.ts` (low-level HTTP transport to the auth-runner sidecar), `runner-validation.ts` (resolves + validates the canonical auth payload for an engine), `canonical-auth-store.ts` (stores candidate auth and decides whether the served payload is still verified), `runner-proxy.ts` (admin-triggered runner actions: run a prompt on demand, mint seed commands), `wrapper-config.ts` + `wrapper-signing-key.ts` (signed per-host wrapper config), `mcp-server.ts` + `mcp-tools.ts` (MCP JSON-RPC + tool registry), `admin-auth.ts` + `admin-passkey.ts` (admin login + WebAuthn), `chatgpt-usage.ts` (ChatGPT usage for the Overview, fetched by the orchestrator) and `claude-usage.ts` (Claude usage, pushed by `clx` through `POST /claude/usage/report` — the `CLAUDE_*` pricing env vars are parsed by `env.ts` but nothing consumes them), `agent-transfers.ts` (the file-transfer pool), `git-director.ts` (clone registry and merge arbitration), `skills.ts` / `agents.ts` / `mcp-memories.ts` (canonical content), `mailer.ts`, and so on.
- **Database** — Drizzle queries against a single schema in `api/src/db/schema.ts`. Services receive a `Database` handle (`api/src/db/client.ts`) and write SQL through Drizzle's typed query builder. No repository layer; tables are queried where they're used.
- **MCP** — `api/src/services/mcp-server.ts`, `mcp-tools.ts`, `mcp-resources.ts`, `mcp-fs.ts`. The HTTP entry point is `/mcp` (routes in `api/src/routes/mcp/index.ts`); auth uses either a per-host API key or an `MCP_OPERATOR_TOKEN` bearer (operator capability). MCP routes use a fourth preflight based on `mcp_session_tokens` bearer tokens.
- **Security primitives** — `api/src/security/`. `secret-box.ts` (libsodium XSalsa20-Poly1305, `sbox:v1` envelope, compatible with legacy PHP), `keyring.ts` (encryption key set + rotation), `password.ts` (argon2id with legacy bcrypt/phpass verification + transparent rehash on login), and `hash.ts` (sha256 helpers).

## The runner sidecar

The `runner/` directory contains a small FastAPI service (`runner/app.py`) that actually talks to OpenAI, Anthropic, and xAI (Grok). The orchestrator itself never calls those APIs; it delegates to the runner over a shared-secret HTTP channel. In the compose stack the runner runs as the service named `auth-runner`. `AUTH_RUNNER_URL` has no default in `api/src/env.ts` (it's optional there); `docker-compose.yml` sets it to `http://auth-runner:8080/verify` for the shipped stack — pointing directly at the `/verify` endpoint, not a generic base URL. `AUTH_RUNNER_SHARED_SECRET` authenticates the calls.

Verification no longer happens on the request/boot path. `runner-client.ts` is the low-level HTTP client (`/verify`, `/verify-claude`, `/verify-grok`, plus a few AI-assist endpoints); `runner-validation.ts` resolves and validates the canonical auth payload for an engine; `canonical-auth-store.ts` ties the two together (`ensureServedVerification`) to decide whether the currently-served payload is still good. A background worker — `startAuthVerificationWorker` in `api/src/ops/auth-verification-worker.ts`, started from `server.ts` after routes are registered — is deadline-driven (it wakes when a canonical credential changes or a re-check falls due) and re-probes on a dynamic schedule: the re-check interval equals the credential's proven-good age, clamped between `AUTH_RUNNER_VERIFY_TTL_SECONDS` (default 900 s) and `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` (default 21600 s), with successful gateway execs counting as proof; hosts fetching auth just read the stored verdict instead of waiting on a live probe. Running a prompt on demand is a separate, admin-triggered operation — `RunnerProxyService.run()` in `runner-proxy.ts`, behind `POST /admin/runner/run` / `run-claude` / `run-grok`. Keeping the runner split from the orchestrator lets you upgrade its SDK versions without touching the orchestrator.

## The wrappers

`cdx`, `clx`, and `cgx` are relative persona aliases to one static Go `cxx` binary built from `wrappers/cxx/`. During a fresh install, `bin/install.sh` creates an installation-unique Ed25519 key, embeds its public key in all five platform binaries, and imports the private key encrypted into `wrapper_signing_keys`. When you onboard a host, the orchestrator emits a POSIX `sh` installer plus typed signed engine config produced by `wrapper-config.ts`. The installer fetches enabled configs first, verifies a shared version/SHA target, and installs `cxx` plus aliases. The binary does three things on every run:

1. Verifies the Ed25519 signature on its config against the public key it embeds at build time.
2. Hits `/sync/bootstrap` to refresh auth, AGENTS/CLAUDE.md and config (best-effort, never blocks).
3. Execs the upstream `codex` / `claude` / `grok` CLI with the prepared env.

The binary self-updates if `wrapper.auto_update` is true in its config: when `POST /cron/check` offers a newer release, the maintenance tick compares it with the signed config. It downloads the release only when version and hash match, lets the new binary check itself against the signed configs of the host (`cxx self-check`), and then replaces the old one. If a check fails, the installed version stays and the cron log names the reason.

## Admin websocket

Live admin events stream over `/admin/ws` using `@fastify/websocket` (see `api/src/ws/server.ts`). The websocket runs in-process — no separate daemon — and requires the same admin session cookie used elsewhere. Services publish events through the singleton `wsPublisher` in `api/src/ws/publisher.ts` (`wsPublisher.publish(type, payload)`); the WS handler fans them out to every connected client. The admin UI discovers the URL via `GET /admin/ws/info`. `ADMIN_WS_ENABLED` defaults to `false` in `api/src/env.ts`, but the shipped `docker-compose.yml` overrides it to `1`, so the websocket is on by default in a standard compose deployment; set it to `0` to disable it. The console then says *Updates paused* at the foot of the sidebar and reads new data only when you open or reload a page.

## Database

Schema is MySQL 8.4, defined as Drizzle table builders in `api/src/db/schema.ts` — that file is the single source of truth. The compose service is named `mysql` and uses the `mysql:8.4` image; there is no MariaDB image in the stack. Schema changes are hand-written SQL in `api/src/db/migrations/`, applied by the runner in `api/src/db/migrator.ts`: automatically at API boot (`RUN_MIGRATIONS_ON_BOOT`, default `true`, via `api/src/ops/boot-migrations.ts`), explicitly by `scripts/deploy.sh`, and on demand through `node dist/migrate.js`. Applied versions live in `schema_migrations`. Do not use `drizzle-kit push` against a live database. Tables you will care about most:

- `hosts` — one row per registered host; state like `api_key_hash`, `secure`, `insecure_enabled_until`, per-engine version strings, and the IP binding fields `ip4`, `ip6`, `allow_roaming_ips`, `reverse_dns_mode` (there is no single `ip_binding` column).
- `auth_entries` / `auth_payloads` — the encrypted canonical auth, versioned.
- `host_auth_digests` — per-host snapshots so sync-status can say "nothing changed" cheaply.
- `admin_users`, `admin_sessions`, `admin_passkeys`, `admin_password_resets` — the admin identity stack.
- `coord_projects`, `coord_project_notes`, `coord_project_todos`, `coord_project_files`, `coord_project_feedback`, `coord_project_events` — the Projects module (all `coord_`-prefixed).
- `chatgpt_usage_snapshots` — ChatGPT quota snapshots.
- `mcp_session_tokens`, `mcp_memories` — MCP identity and host memory store; generic MCP access logs have been removed; `shared_memories` (+ `_chunks`, `_revisions`) and `coord_project_memories` are the other two memory scopes.
- `secrets` — credentials supplied to agents over MCP.
- `agent_sessions`, `agent_events`, `agent_prompts`, `agent_messages` — the agent sessions model behind the Agents page.
- `agent_bus_addresses`, `agent_bus_conversations`, `agent_bus_conferences`, `agent_bus_messages`, `agent_bus_relays` — Agent Messaging.
- `git_clones`, `git_worktrees`, `git_merge_requests` — Git Director.
- `agent_transfers`, `agent_transfer_events` — the File Transfer pool and its audit trail (bytes live on disk under `<DATA_ROOT>/transfers/`).
- `wrapper_signing_keys` — Ed25519 signing keys used by `wrapper-signing-key.ts`.

The MySQL container lives next to the app in `docker-compose.yml`; backups are your responsibility.

## Engine support

Everything that can vary by engine takes an `Engine` value from `api/src/util/engine.ts` — `ENGINE_CODEX`, `ENGINE_CLAUDE`, or `ENGINE_GROK`. A single host runs any nonempty subset of the three; the wrappers report their capabilities back on register. The console, config builder, and the sync flow all branch on engine where needed.

## Source references

- api/src/server.ts (Fastify boot, plugin order, lifecycle)
- api/src/routes/index.ts (route mounting tree)
- api/src/routes/admin/pages/static.ts (SPA shell + adminSpaHtmlPreHandler)
- api/src/http/plugins/capabilities.ts, api/src/security/route-capabilities.ts (per-route capability guard)
- api/src/ops/agent-transfers-worker.ts (file-transfer expiry sweeper, one of the boot-time workers)
- api/src/services/host-auth.ts (auth distribution, host lifecycle)
- api/src/services/host-management.ts (registration, mutations)
- api/src/services/wrapper-config.ts, api/src/services/wrapper-signing-key.ts (signed per-host config + Ed25519 keys)
- api/src/services/runner-validation.ts (resolves + validates canonical auth payloads)
- api/src/services/runner-client.ts (low-level HTTP client to the auth-runner)
- api/src/services/canonical-auth-store.ts (ties validation + runner verify + digests together)
- api/src/services/runner-proxy.ts (admin-triggered run / seed-command actions)
- api/src/ops/auth-verification-worker.ts (background re-verification loop, replaces startup-path checks)
- api/src/services/mcp-server.ts (JSON-RPC dispatch)
- api/src/ws/server.ts, api/src/ws/publisher.ts (admin WS + event bus)
- api/src/db/schema.ts (Drizzle schema, single source of truth)
- api/src/env.ts (env var defaults, incl. ADMIN_WS_ENABLED, AUTH_RUNNER_VERIFY_* )
- docker-compose.yml (compose-level env var overrides, e.g. ADMIN_WS_ENABLED, AUTH_RUNNER_URL)
- runner/app.py (FastAPI verify / exec endpoints)
- wrappers/cxx (common Go module and Codex/Claude/Grok/Kimi personas)
- bin/install.sh and api/src/ops/setup-signing-key.ts (installation signing-key lifecycle)

## Kimi Code

Kimi Code uses the existing engine-scoped services with a server-owned OAuth refresher and server-polled usage. The host receives access-only credentials. Its independent `/kimi/v1` surface is disabled by default. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
