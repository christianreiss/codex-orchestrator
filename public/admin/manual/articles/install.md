---
title: Installing and bootstrapping
section: Orientation
order: 30
summary: Installing with bin/install.sh, the nine-step first-run wizard and how the first hosts come online.
tags: [getting-started]
sources: README.md, bin/install.sh, docker-compose.yml, caddy/Caddyfile, api/src/env.ts, api/src/server.ts, api/src/db/schema.ts, api/src/db/baseline/schema.sql, api/src/routes/health.ts, api/src/routes/admin/setup/index.ts, api/src/services/setup-status.ts, api/src/services/setup-wizard.ts, api/src/services/admin-users.ts, api/src/services/wrapper-signing-key.ts, api/src/services/wrapper-bin-registry.ts, api/src/security/keyring.ts, api/src/ops/setup-signing-key.ts, frontend/src/routes/setup/+page.svelte, frontend/src/lib/components/setup/SeedAuthPanel.svelte, frontend/src/lib/components/dashboard/OnboardingNotice.svelte, wrappers/Makefile
---

Grok Build (`cgx`) is supported alongside Codex, Claude and Kimi Code; see [Grok Build](cgx) for
subscription login, centralized renewal, native receiver, and gateway details.

Orchestrator ships as a Docker Compose stack: the Node API, MySQL 8.4, the auth runner, and Caddy as the TLS/reverse proxy. `bin/install.sh` walks you through first-time configuration and brings up the stack.

## Stack overview

Four services are defined in `docker-compose.yml`:

| Service | Image | Notes |
|---|---|---|
| `api` | Node/Fastify | Listens on `127.0.0.1:8488` (host) → `8080` (container). Runs read-only with all capabilities dropped. |
| `mysql` | `mysql:8.4` | **MySQL 8.4**, not MariaDB. Data stored under `<DATA_ROOT>/mysql_data`. |
| `auth-runner` | Python sidecar | Receives `RUNNER_SHARED_SECRET` (separate from the API-side `AUTH_RUNNER_SHARED_SECRET`). |
| `caddy` | Caddy | **Profile-gated** (`profiles: ["caddy"]`). Not started by default. |

`DATA_ROOT` defaults to `/var/docker_data/codex-auth.example.com`. Change it in `.env` before first boot. The internal Docker network `codex_auth` uses subnet `172.30.250.0/24` by default; override with `CODEX_AUTH_SUBNET` and `CODEX_AUTH_GATEWAY`.

### Starting Caddy

Because Caddy is behind the `caddy` profile, it does **not** start with a plain `docker compose up -d`. To include it:

```bash
docker compose --profile caddy up -d
```

## First boot

1. **Clone and run the installer.** `bin/install.sh` prompts for `.env` values, generates all installation-owned secrets plus an installation-specific wrapper signing key, builds/publishes all five `cxx` platforms, provisions the schema, imports the private key encrypted, starts the critical stack with bounded waiting, and probes both local and public readiness. Continue only when it prints `READY` and the exact `/admin/setup` URL; `INCOMPLETE` is always non-zero.
2. **Schema.** The Drizzle schema in `api/src/db/schema.ts` mirrors the database; the hand-written SQL in `api/src/db/migrations/` is what actually changes it. Those migrations *extend* a schema rather than create one, so an empty database is bootstrapped from `api/src/db/baseline/schema.sql` by `migrate.js --init-schema` — which applies the baseline only when `information_schema` reports no application tables, then migrates on top, and is therefore safe to re-run against a populated database. The API applies every pending migration on boot (`RUN_MIGRATIONS_ON_BOOT`, default on) and `scripts/deploy.sh` applies them explicitly before starting the stack, so a normal deploy needs no manual step. To drive it yourself: `docker compose run --rm -T api node migrate.js` (or `--list` / `--check` / `--dry-run`). Do **not** use `drizzle-kit push` against a real database — it reconciles the whole mirror and cannot express foreign keys.
3. **Claim the first owner.** `/admin/setup` is the only console surface for an empty install. The claim is serialized, always creates one active owner, and signs it in immediately. Do not expose an unclaimed installation.
4. **Finish operational onboarding.** The setup wizard continues past the owner claim through engines, accounts, fleet defaults, agent rules, modules, collaboration and an optional first host. None of those block the console, and everything unanswered stays in a notice on the Overview until verified canonical auth, host registration, and first sync are present.
5. **Wrapper signing lifecycle.** Setup injects the generated public key through Go linker data without modifying tracked `pubkey.pem`, imports the private PEM as a secretbox envelope, verifies DB read-back/signing, and only then removes plaintext. Existing installations are never auto-rotated; mismatches and mixed artifacts fail closed.

## The installer

For the pfSense pilot, assign only Codex, enable managed updates, and select a host posture permitting full filesystem access. The installer accepts pfSense CE 2.9.0 on amd64 with FreeBSD OSVERSION 1600018. When run as root, Codex tools have root access to the firewall. Restricted sandbox profiles cannot be enforced on this port.

`bin/install.sh` takes an empty Docker host to a working console. Docker with the Compose v2 plugin, `curl`, `openssl` and coreutils are the only hard dependencies — a Go toolchain, `make` and `python3` are used when present and run in a purpose-built container when they are not. The host needs at least 2 CPUs: `media-worker` and `auth-login` are limited to 2 each and Docker refuses a limit above the host's count, so `prereqs` stops a one-CPU host before any build. It warns below 3 GB of memory, which the API image build needs. `bin/setup.sh` remains as a shim that execs this script.

Twelve steps run in order, each independently re-runnable: `prereqs`, `secrets`, `dataroot`, `urls`, `tls`, `wrappers`, `datatier`, `schema`, `apptier`, `signer`, `owner`, `verify`. The database and API start in separate steps deliberately — the API fails closed on a pending migration, so the schema has to exist before it opens a listener.

Three properties are load-bearing:

- **Every step is re-runnable.** Steps record themselves in a state file and skip when their work is already done, and each re-derives its own preconditions instead of trusting its predecessor, so an interrupted run resumes rather than restarting. Configuration steps re-apply (a changed URL or TLS choice takes effect); the expensive ones (`wrappers`, `schema`, `signer`, `owner`) skip.
- **Machine-drivable.** `--json` puts one object per step on stdout while the human terminal UI goes to stderr, so an agent and a person can read the same run. `--non-interactive` never prompts: missing input is one error naming everything missing, not a question loop. Passwords are passed as files (`--admin-pass-file`), never as flag values, because arguments are visible in the process list.
- **Fails closed.** `READY` is printed only after `/healthz`, all six critical `/readyz` checks, and the public URL pass. Anything less prints `INCOMPLETE` and exits non-zero. Existing secrets are preserved; mismatched keys, mixed wrapper versions, incomplete matrices and multiple active database signers fail rather than being rotated.

Selective runs: `--from <step>` redoes a step and everything after, `--only <step>` runs exactly one, and `--force wrappers` sets a partial or foreign-signed matrix aside and rebuilds — refusing, without touching anything, once the plaintext signing key has been removed, because replacing a signing key means rolling every deployed host in the same window.

Image building lives in `datatier`, not `apptier`. After editing the API or rebuilding the admin SPA, run `--only datatier` before `--only apptier`, or the container keeps serving the previous build.

Diagnosis: `bin/install.sh doctor` maps each failing check to the command that fixes it and works with the stack down — it reports the API as unreachable rather than crashing inside `compose exec`. `verify` re-runs the readiness checks; `print-env` prints the resolved configuration with secrets masked.

Recovery on the server, without the console: `bin/install.sh reset-owner-password` sets a new password for a locked-out owner, and `bin/install.sh api-traffic on|off|status` turns API traffic back on after **API traffic: Off** left nobody signed in (sign-in answers 503 too). Both stop the API for a moment around the write and start it again; `api-traffic status` only reads. Neither has an HTTP route.

## The first-run setup wizard

`/admin/setup` is the console's front door on an unclaimed installation, and `/admin` stands down in its favour until the auth state has settled. Nine steps:

| Step | What it asks | Blocking |
|---|---|---|
| Infrastructure | Nothing — it reports the six critical checks (`database`, `migrations`, `runner`, `signer`, `wrappers`, `public_base_url`) and the command that fixes each. The `runner` check is the auth runner's own health for the engines you run, not a stored credential: an expired login never fails it. After a host repair, choose **Check again**, which probes the runner again before re-reading the checks. Continue unlocks when all six pass. | **yes** |
| Owner | The one-time first-owner claim, which issues the session inline. | **yes** |
| Engines | Any of Codex, Claude, Grok and Kimi Code, or none yet. Drives the next step. | no |
| Accounts | One canonical credential per selected engine. Each engine's badge says what is stored: **Not connected yet**, **Waiting for check** (stored, the provider check is still to come), **Verified**, or **Sign-in failed** (the stored login was rejected, so the panel opens on **Sign in here**). Skipped when no engine was chosen. | no |
| Fleet defaults | Model and reasoning effort — **and the write that activates MCP**, so this step saves instead of offering Skip. | no |
| Agent rules | Optional custom instructions, added to the standard rules every host already gets. Rules written by hand are changed under **Library › Agent rules** instead. | no |
| Modules | Projects and Secrets, both off until enabled. | no |
| Collaboration | Agent sessions and Messaging, both off until enabled. | no |
| First host | Optional. Registers a host, prints its one-time installer command and follows the install. Once the first agent runs there, the step opens its conversation. | no |

Only the first two block: infrastructure is not fixable from a browser, and nothing else can be written without the session the owner claim issues. Everything after has **Skip**, because "no" is a complete answer to most of it, except Fleet defaults; on the last step **Finish** does the same. Leaving a step that holds something unsaved asks first.

Position and completion persist in a `setup_wizard_state` blob behind `GET`/`POST /admin/setup/wizard`, so an interrupted run resumes from the notice on the Overview and a finished or dismissed one stops nagging. That blob exists because neither existing notion can carry it: `setup_complete` is `criticalComplete && ownerCreated` and goes true at step two of nine, and a `next_action` can only ever be complete-when-done, which would leave anyone who declined every optional module staring at a permanently unfinished list.

**Fleet defaults is not cosmetic.** A fresh install has no `client_config_documents` row. Without one the managed feature context reports `config_missing` and resolves skills, memory, projects and secrets to disabled *before their own switches are read* — so enabling Projects on a brand-new install does nothing at all. `POST /admin/model-defaults/:engine` (and the admin config store routes) create that row, while the matching `GET` returns a default that was never persisted, which is how a console can look configured while every managed feature is dark. The wizard therefore saves Codex defaults on that step whatever way you leave it, also with **Back** or the step list and also when no engine was chosen: it is MCP activation, not credentials. **Skip** appears there only after the server refused the save, and the notice on the Overview then stays.

## Environment variables the app reads

These are the variables consumed by `api/src/env.ts`. The file is parsed with Zod; process environment always wins over any `.env` file.

### Hard requirements (fail-fast)

- **Either `ENCRYPTION_ACTIVE_KEY` or `AUTH_ENCRYPTION_KEY` must be set.** Both accept 32 raw bytes, base64-encoded. The app refuses to start if neither is present. Back these up carefully — losing them destroys all encrypted auth payloads.
- `AUTH_RUNNER_SHARED_SECRET` is required when `AUTH_RUNNER_URL` is set.
- `ADMIN_WEBAUTHN_ORIGIN` is required when `ADMIN_WEBAUTHN_RP_ID` is set.

### Core

- `PUBLIC_BASE_URL` — canonical base URL the installer script embeds.
- `PUBLIC_BASE_URL_REQUIRED` — bool, default `true`. Makes installer-command creation fail while no base URL is configured; it does not validate request `Host` headers.
- `ADMIN_SESSION_COOKIE` — default `codex_admin_session`.
- `ADMIN_SESSION_TTL_MINUTES` — default `43200` (30 days) in `env.ts`, clamped to 5 minutes to 7 days. The sign-in cookie is set once, so you sign in again after that time. `auth-admin.ts` extends the session's own database row on use, once half of its time is over.
- `ADMIN_WEBAUTHN_RP_ID`, `ADMIN_WEBAUTHN_ORIGIN`, `ADMIN_WEBAUTHN_RP_NAME` — passkey relying-party metadata.
- `ADMIN_WS_ENABLED` — defaults to `false` in env.ts, but **the compose file sets it to `1` (enabled) by default** when using the compose stack. Also: `ADMIN_WS_PUBLIC_URL`, `ADMIN_WS_HEARTBEAT_SECONDS`, `ADMIN_WS_BACKLOG_LIMIT`.
- `CORS_ALLOWED_ORIGINS` — default empty (no cross-origin browser access).
- `LISTEN_HOST` (default `0.0.0.0`), `LISTEN_PORT` (default `8080`), `LOG_LEVEL` (default `info`), `LOG_PRETTY` (default `false`), `STATIC_ROOT` (defaults to the bundled `public/admin`).
- `INSTALLATION_ID` — optional installation identifier.

### Agent sessions

- `AGENT_PORTAL_RETENTION_HOURS` — default `24`; how long an ended agent session stays readable on the Agents page and the portal.
- `AGENT_PORTAL_BRIDGE_TTL_SECONDS` — default `900`; lifetime of the per-session bridge token a wrapper uses to register and heartbeat.
- `AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS` (default `45`) and `AGENT_PORTAL_RELAY_FRESH_SECONDS` (default `60`) — the two windows that decide whether a client shows as online and whether its instruction relay counts as open.

### Observability

- `OTEL_TRACES_ENABLED` — bool, default `false`. When off, no OpenTelemetry package is imported. When on, the exporter is configured with the spec-standard `OTEL_EXPORTER_OTLP_*` / `OTEL_TRACES_SAMPLER*` variables, which the SDK reads directly.
- `OTEL_SERVICE_NAME` — default `codex-orchestrator-api`.

### Auth runner

- `AUTH_RUNNER_URL`, `AUTH_RUNNER_SHARED_SECRET` — how the API reaches the Python runner. **Note:** the compose file passes `RUNNER_SHARED_SECRET` to the `auth-runner` container; `AUTH_RUNNER_SHARED_SECRET` is what the API reads. These are separate variables for different services.
- `AUTH_RUNNER_TIMEOUT` — default `8` (seconds). HTTP timeout used for calls to the runner (health checks, verify, exec).
- `AUTH_RUNNER_VERIFY_TTL_SECONDS` — default `900`. Minimum re-check interval for the background auth-verification worker's dynamic schedule.
- `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` — default `21600`. Ceiling for the dynamic schedule: the re-check interval grows with how long the credential has been proven good, and successful gateway traffic counts as proof (probes stay idle while real traffic flows).
- `AUTH_RUNNER_IP_BYPASS` — bool, default `false`. Bypass runner IP checks.
- `AUTH_RUNNER_BYPASS_SUBNETS` — subnets exempt from runner IP checks (used when `AUTH_RUNNER_IP_BYPASS` is true).

### Encryption / keyring

- `ENCRYPTION_ACTIVE_KEY`, `ENCRYPTION_KEYS`, `ENCRYPTION_ACTIVE_KID` — key material for `api/src/security/keyring.ts`. Legacy `AUTH_ENCRYPTION_*` variants are accepted.
- `AUTH_SEED_TOKEN_TTL_SECONDS` — default `900`. TTL for single-use seed tokens.

### Database

- `DB_CHARSET` — default `utf8mb4`.
- `DB_POOL_SIZE` — default `10`.
- `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` — empty by default: the API fetches MySQL's RSA key for the first `caching_sha2_password` sign-in only from the bundled `mysql` service. The key is not verified; set `true` for an external MySQL on a trusted network, `false` to refuse it always.

### Proxy / host validation

- `TRUST_X_FORWARDED` — trust the `X-Forwarded-*` headers from upstream proxies.
- `TRUSTED_PROXY_CIDRS` — networks your proxy calls from, in CIDR form. Forwarded headers from any other address are ignored, and with none listed all of them are (the API warns at boot). With several proxies in a row, list all of them: the last unlisted address in `X-Forwarded-For` counts as the client.
- `MCP_ALLOW_REQUEST_HOST_ORIGIN` — bool, default `false`.
- `INSECURE_GRACE_MINUTES` — default `60`. Grace window for insecure hosts.

### Storage / sync

- `DATA_ROOT` — overrides the default storage layout. Wrapper binaries live under `<DATA_ROOT>/wrapper/v2/bin/...` (or `storage/wrapper/v2/bin/...` relative to the repo root when unset).
- `CODEX_SYNC_BASE_URL` — override sync base URL.

### Boot behaviour

- `RUN_MIGRATIONS_ON_BOOT` — bool, default `true`. Applies every pending file in `api/src/db/migrations/` before the listener opens (`api/src/ops/boot-migrations.ts`). Setting it to `0` does not disable the *check*: boot still fails when a migration is pending, so the API never serves against an unexpected schema.
- `MIGRATIONS_LOCK_TIMEOUT` — int seconds, default `120`. How long to wait for the `GET_LOCK` migration lock when several API instances boot at once.
- `MIGRATIONS_DIR` — optional path override for the migration directory. Empty means "next to the bundle" (`dist/migrations`), which is correct for the shipped image.

### MCP

- `MCP_OPERATOR_TOKEN`, `MCP_FS_ROOT` — MCP operator bearer + filesystem tool root; the `fs_*` tools register only when `MCP_FS_ROOT` resolves to an existing directory (see [mcp](/admin/manual/mcp)).
- `MCP_FS_MAX_READ_BYTES` (default 1 MiB), `MCP_FS_MAX_LIST_ENTRIES` (default `1000`), `MCP_FS_MAX_SEARCH_HITS` (default `200`) — per-call caps for those tools.
- `MCP_SCHEMA_ENFORCE` — bool, default `false`. Off, tool arguments that miss a tool's advertised input schema in a way the older checks allowed are accepted and logged once (tool, field, keyword, value type; never the value). On, every advertised schema keyword refuses with `Invalid params`.

### Mailer

- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_SECURE` — optional mailer; password reset flows are inert without these.

### Misc

- `DEFAULT_HOST_ENGINES` — `codex`, `claude`, or `codex,claude`; default when registering.

### ChatGPT quota refresh

- `CHATGPT_USAGE_CRON_INTERVAL`, `CHATGPT_BASE_URL`, `CHATGPT_USAGE_TIMEOUT`

Check `.env.example` in the repo for the full, current list.

## Caddy configuration

Caddy is configured via `caddy/Caddyfile`. The domain is set with `$CADDY_DOMAIN`. TLS is imported from a fragment file selected by `$CADDY_TLS_FRAGMENT`:

- `tls-acme.caddy` — Let's Encrypt ACME
- `tls-custom.caddy` — custom certificate files (paths configured via `$CADDY_TLS_DIR`)

**Caddy terminates TLS and reverse-proxies every path to the API**, including `/admin*` and the admin WebSocket at `/admin/ws`. It does not request client certificates; the admin console is protected by its session cookie.

If a proxy you run in front terminates mTLS, the API does not read any `X-MTLS-*` header it forwards.

## Seeding the canonical auth

Hosts cannot fetch auth until the orchestrator has its own copy. You add it in the wizard's **Accounts** step, later with **Add account** on [Accounts](accounts), or while you add a host whose engine has no account yet. All three use the same form (`SeedAuthPanel`), with these ways:

- **Sign in here** (Codex and Claude). The server runs the vendor's own login and you finish it in your browser.
- **Upload.** Paste the credential or pick the file. The route is `POST /admin/auth/upload`.
- **One-time command.** `POST /admin/auth/seed-command` mints a single-use token, backed by an `auth_seed_tokens` row. The generated `curl | bash` snippet is copied automatically. Run it on the machine that currently holds the canonical `~/.codex/auth.json` (or `~/.claude/.credentials.json`); for Grok and Kimi Code it runs a device login of its own. The seed endpoint is `POST /seed/auth/{token}` (aliased to `/seed/v2/auth/{token}`). Tokens are UUIDs and are consumed on success. Token TTL is controlled by `AUTH_SEED_TOKEN_TTL_SECONDS` (default 900 s).

The GET twin at `/seed/auth/{token}` returns an executable shell script that reads your local credential file and POSTs it back.

Every candidate is verified against the live provider before it is stored, and the panel reports which of the three outcomes happened rather than a blanket success: `POST /admin/auth/upload` answers 200 even when the live runner probe leaves a candidate `pending` or `failed`, and the setup checklist counts only **verified** credentials — so a stored-but-unverified value keeps the step open. When the auth runner itself cannot check an engine's credentials (its last health probe failed) that engine's panel says so up front instead of letting every attempt fail; a credential that merely failed its own check does not trigger that warning.

## Registering a host

`POST /admin/hosts/register` creates a host row and returns a one-shot installer token. The token is stored in `install_tokens`. `GET /install/{token}` (aliased to `/install/v2/{token}`) returns a launcher without credentials that checks `python3`, `curl` and a writable bin directory; only when they pass does it consume the token with `POST /install/{token}`, which emits the per-host POSIX shell installer. A failed check leaves the token usable: fix the cause and re-run the same command. It installs one `cxx` plus relative `cdx -> cxx` and/or `clx -> cxx` aliases into `/usr/local/bin` by default (root/passwordless `sudo` required; `BIN_DIR` is the explicit custom-prefix override). The console shows it as a `curl … | sh` command after **Add host** on [Hosts](hosts), and again under **More → Reinstall…** on the page of a host.

What the installer actually does on the target machine:

1. Fetches every enabled signed per-host config first and refuses to continue
   unless their common wrapper version/SHA metadata agrees.
2. Downloads one platform-specific `cxx`, verifies SHA-256, and installs it
   with enabled relative aliases. Existing regular `cdx`/`clx` wrappers are
   atomically replaced by aliases during migration.
3. When Claude is requested, prepares Node.js/npm. It prefers the OS Node
   runtime plus a pinned Corepack npm shim and falls back to the OS npm package.
   This is best-effort: where the OS has no usable Node.js (e.g. XCP-ng 8.3
   dom0) it warns and the Claude CLI installs from the registry's
   sha512-verified native platform package instead.
4. Invokes `cxx cron install` and `cxx cron run --minimal` once each. The
   coordinator installs one shared schedule and boots every enabled persona
   exactly once, installing Codex and/or Claude Code at the server-selected
   version. A privileged system-schedule migration discovers every actual
   owner in the standard cron spools. Strictly validated spool filenames stay
   eligible when static Go `os/user` cannot resolve an NSS/SSSD-only owner;
   config-owner/sudo/current/root safeguards still require lookup validation.
   It snapshots each crontab, removes only lines ending in an exact managed
   marker, and restores every changed crontab plus the new system entry if
   cleanup cannot complete.
5. Installs the per-user `cxx-agent` background worker. It remains present when
   Agent Messaging is disabled; on Claude-capable hosts it also uploads changed
   native credential generations written by detached Claude daemons.
6. Prints `READY` only after the common wrapper, every CLI, and cron setup verifies. Any
   partial failure prints `INCOMPLETE`, exits non-zero, and gives a direct retry;
   wrapper/config failures require minting a fresh single-use installer. On a
   terminal with room the run is one live card that ends in `Ready`, `Needs attention`
   or `Incomplete` (the last always with a non-zero exit); output piped to a file or
   run over SSH without a terminal keeps the `READY`/`INCOMPLETE` lines.

## Wrapper distribution

Canonical wrapper source is the Go module under `wrappers/cxx/`. CI
cross-compiles once per platform and publishes a single-version release
fragment. After extracting it to a stage root, operators run
`cd wrappers && make publish-release OUTROOT=<stage-root> PUBLISH_ROOT=<DATA_ROOT>/wrapper/v2/bin`.
That target validates the complete incoming matrix and existing rollback
payloads before mutation, publishes immutable version directories, and merges
each platform manifest atomically without dropping earlier builds. Exact
historical per-engine artifacts stay immutable, while compatible old URLs fall
back to the matching common bytes. `wrapper-bin-registry.ts` discovers the
published store. Hosts self-update between runs through `POST /cron/check`,
which names the exact `/wrapper/v2/bin/...` artifact for their platform.

## Post-install smoke test

- The Overview shows **Finish setting up** (later **Resume setup**) while the wizard is unfinished and at least one step is still open. Its button opens the first open step; **Dismiss** hides it for good.
- Look at **Credential check** on the [Overview](dashboard): it should say *Ready*. The round arrow beside it tests every engine that is switched on; it calls `POST /admin/runner/run` for Codex and `POST /admin/runner/run-claude` for Claude.
- On [Hosts](hosts) a new host says *Not installed yet* until its installer has run. The filter *No credentials yet* lists hosts that have not received the sign-in of an engine.

## Backups

There is no built-in backup job. Back up:

1. The MySQL volume (`docker-compose.yml` names the data volume for you).
2. The encryption keyring referenced by `Keyring` (the values in `ENCRYPTION_KEYS` / `AUTH_ENCRYPTION_KEYS`).
3. The wrapper signing key — held in the `wrapper_signing_keys` table. Several keys may be active at once and all of them sign, so *adding* a replacement is non-breaking, but rotating still requires every host to self-update: a binary verifies with the one public key embedded in it, so retiring the old key breaks every host that is not yet on a binary embedding the new one. Follow the runbook in `docs/wrapper-v2-architecture.md`. Losing the key is the hard case — it requires re-issuing the key and re-deploying binaries before any host can verify its config again.

Without the encryption keys you cannot decrypt `auth_payloads`. The app will still run, but every host will fail sync until a fresh canonical auth is re-uploaded.

## Source references

- README.md (quick start)
- bin/install.sh (the twelve installer steps, `doctor`, `--json` / `--non-interactive`)
- api/src/db/baseline/schema.sql and `migrate.js --init-schema` (empty-database bootstrap)
- api/src/routes/admin/setup/index.ts (`/admin/setup/status`, `/owner`, `/wizard`)
- api/src/services/setup-status.ts (the six critical checks, next actions)
- api/src/services/setup-wizard.ts (`SETUP_WIZARD_STEPS`, `setup_wizard_state`)
- frontend/src/routes/setup/+page.svelte (wizard rail, blocking rules, `?step=`)
- frontend/src/lib/components/setup/SeedAuthPanel.svelte (the shared credential form)
- frontend/src/lib/components/dashboard/OnboardingNotice.svelte (resume card)
- docker-compose.yml (stack definition)
- caddy/Caddyfile (TLS termination and reverse-proxy config)
- api/src/env.ts (all env var definitions and validation)
- api/src/server.ts (Fastify boot)
- api/src/db/schema.ts (Drizzle schema — single source of truth)
- api/src/routes/install/index.ts (install / seed endpoints)
- api/src/services/admin-auth.ts (login-time session TTL clamp, isEnforced/countAdmins)
- api/src/http/plugins/auth-admin.ts (rolling session TTL clamp on every request)
- api/src/services/wrapper-config.ts (signed per-host config bakery)
- api/src/services/wrapper-signing-key.ts (Ed25519 keypair from wrapper_signing_keys)
- api/src/services/wrapper-bin-registry.ts (per-platform binary inventory)
- api/src/routes/admin/overview/index.ts (authUpload, seedCommand, runner probes)
- api/src/routes/admin/hosts/index.ts (register, quick-register)
- api/src/security/keyring.ts (encryption keyring)
- bin/install.sh and api/src/ops/setup-signing-key.ts (installation signing-key lifecycle)

## Kimi Code

Choose Kimi Code during setup or host registration to install the native Kimi Code binary and the `ckx` wrapper persona. Seed a dedicated device login with `ckx login`; the archived Python `kimi-cli` is not supported. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
