# Installation Guide

Hosts may enable any nonempty subset of Codex, Claude, Grok Build, and Kimi Code. Grok uses
`cgx`, a signed engine-specific config, and the shared `cxx` binary. Seed Grok
with a dedicated login: `cgx login` and the admin seed command both run
`grok login --device-auth` in a throwaway `GROK_HOME` and erase it after upload.
Do not copy a live `~/.grok/auth.json`: xAI rotates the refresh token on every
refresh, so a login must have exactly one refresher (`GROK_SEED_AUTH_PATH`
explicitly opts into uploading an existing file nothing else will use). Legacy
web-login and xAI API-key accounts are unsupported.
Managed launches receive access-only credentials; the server owns refresh. See
[Grok installation and runtime contract](interface-cgx.md).


Setting up the Codex Auth stack with Docker, admin login, and the common `cxx`
wrapper exposed through the `cdx` / `clx` / `cgx` / `ckx` aliases.

## The name

The product is called **Iris**; its repository is `irisfleet`. Until December 2026 it was Codex Orchestrator, and
everything a machine reads keeps that name on purpose: `~/.config/codex-orchestrator` and
`~/.cache/codex-orchestrator` on the hosts, the Compose project and its volumes, the default data root, the Go
module path, the npm package names, the MCP server name and the telemetry service name. Renaming them would break
installed hosts or orphan volumes and change nothing a person sees. An existing checkout may keep its directory;
GitHub redirects the old clone address.

## Prerequisites

- **Docker**, with the Compose v2 plugin. The legacy `docker-compose` binary will
  not do.
- **`git`**, for the checkout and for `bin/orchestrator update`.
- **Python 3, `curl`, `openssl`, `awk`, `flock`, `tar`, and GNU coreutils**
  (including `du`, `df`, `realpath`, and `sha256sum`) on the host. The installer
  checks these before proceeding; Python validates rollback configuration.
- At least 2 CPUs. `media-worker`, `auth-login`, `chat-runner` and `chat-sandbox` are limited to 2 CPUs each and
  Docker refuses a limit above the host's count, so the installer stops a
  one-CPU host before it builds anything. It warns below 3 GB of memory, which
  the API image build needs.
- A host Go toolchain and `make` are optional: wrapper compilation uses a
  container when they are absent.
- Internet egress at build time. The API image installs the API and admin console
  dependencies from npm. The auth-runner image pulls the Codex CLI from
  GitHub releases, Node from nodejs.org, and `@anthropic-ai/claude-code` plus
  the official `@xai-official/grok-linux-{x64,arm64}` Grok package from npm. An
  air-gapped install needs a mirror for all of them.
- A current browser for the admin console: Safari 16.4, Chrome or Edge 111,
  Firefox 128, or newer. The console's styles (Tailwind CSS 4) use cascade
  layers, `color-mix()` and `@property`, which older browsers lack.
- TLS termination for public deployments, either:
  - your own reverse proxy or ingress that terminates TLS and forwards accurate
    `X-Forwarded-*` headers (`--tls none`), or
  - the bundled Caddy profile, which serves :443 with ACME or supplied certs.
- Host paths for persistent data, all created under the data root you choose:
  `store` (wrapper artifacts, uploads), `mysql_data`, `caddy/tls`. ACME state lives in the `caddy_data` / `caddy_config` named volumes
  so certificates survive `docker compose down`.

## Install

Run the installer from a checkout of the `main` branch on the Docker host:

```bash
git clone https://github.com/christianreiss/irisfleet.git
cd irisfleet
bin/orchestrator setup
```

That is the whole install. (Without root, the `dataroot` step may stop once and
print a single `sudo chown` command; run it and start the installer again.) It takes an empty Docker host to a working console:
generates every secret, creates the data directories, wires TLS, builds this
installation's wrapper fleet, provisions the database schema, starts the stack,
creates the first owner, and verifies readiness — printing `READY` and the
console URL only when all of it passed.

`bin/orchestrator setup` runs `bin/install.sh`, so the flags and steps below apply to both, and the other `bin/orchestrator` commands (start, stop, update) use the same tool. `bin/setup.sh` still works too; it is a shim for the same installer.

### Steps

Twelve, in order, each independently re-runnable:

| Step | What it does |
|------|--------------|
| `prereqs` | Checks the host commands listed above and Docker/Compose v2. Reports whether wrapper builds will use the host toolchain or a container. |
| `secrets` | `.env` from `.env.example` at mode 0600; generates `AUTH_ENCRYPTION_KEY`, `INSTALLATION_ID`, database credentials, one runner shared secret written to both names (`AUTH_RUNNER_SHARED_SECRET`, `RUNNER_SHARED_SECRET`) and `AUTH_LOGIN_SHARED_SECRET` for the console sign-in sidecar. |
| `urls` | `PUBLIC_BASE_URL`, `CODEX_SYNC_BASE_URL`, and `CADDY_DOMAIN`. (`--runner-url` is accepted and ignored.) |
| `dataroot` | Prompts for `DATA_ROOT` (default `/var/docker_data/<public host>`, or `/var/docker_data/codex-orchestrator` while the URL is still an `example.com` placeholder) and creates the directory tree. The containers run as uid 10001 and own a few paths in it, which only root can give away: without root the step stops and prints the one `sudo chown` command to run before repeating the install. |
| `tls` | `acme`, `file`, `selfsigned` or `none`; sets `TRUST_X_FORWARDED` + `TRUSTED_PROXY_CIDRS` to match. |
| `wrappers` | Generates this installation's Ed25519 keypair, then cross-compiles and publishes `cxx` for five platforms with that public key baked in. Once an API container exists it no longer builds: a running installation publishes wrappers through `scripts/deploy.sh`. |
| `datatier` | Builds images, starts `mysql` and `auth-runner`, waits for both to be healthy. |
| `schema` | `migrate.js --init-schema` — creates the schema on an empty database, then migrates. |
| `signer` | Imports the private signing key encrypted into the database, then deletes the plaintext copy. |
| `apptier` | Starts `api`, `media-worker`, `slop-worker` and configured `caddy`, waiting for health when Compose supports it, then `auth-login` (console sign-in), `chat-runner` (Iris Chat), `chat-sandbox` (its files and programs) and `chat-voice` (speaking), which may fail without stopping the install. Provider usage runs inside the API owner. Starts only — image building happens in `datatier`. |
| `owner` | Creates the first owner through the one-time claim and signs it in. |
| `verify` | `/healthz`, all six critical `/readyz` checks, and the public URL. |

The database and API start in separate steps on purpose: the API fails closed on
a pending migration, so the schema has to exist before it opens a listener.

### Re-running and resuming

Re-running is always safe. Configuration steps re-apply so a changed URL or TLS
choice takes effect; the expensive ones (`wrappers`, `schema`, `signer`, `owner`)
record themselves and skip.

```bash
bin/install.sh                          # resume where it stopped
bin/install.sh --from wrappers          # redo that step and everything after
bin/install.sh --only schema            # exactly one step
bin/install.sh --force wrappers         # repeat a recorded step, replacing artifacts
```

`--force wrappers` is the escape hatch for a partial or foreign-signed matrix: it
sets the old one aside and rebuilds. It refuses — without touching anything —
once the plaintext signing key has been removed, because replacing a signing key
means rolling every deployed host in the same window, and while an API container
exists, because publishing then has to follow writer quiescence in
`scripts/deploy.sh`. See `docs/wrapper-v2-architecture.md`.

**Picking up changed code**: image building lives in `datatier`, not `apptier`.
`--only apptier` restarts the API against the image it already has, so after
editing the API or the admin console run `--only datatier` first. Otherwise the
container keeps serving the previous build and the change appears not to have
worked. The image builds the console from `frontend/` itself; a local
`npm run build` there does not reach it.

### Non-interactive and scripted installs

```bash
bin/install.sh --json --non-interactive \
  --url https://codex.example.com \
  --tls acme --acme-email ops@example.com \
  --admin-name "Ada Lovelace" --admin-user ada --admin-email ada@example.com \
  --admin-pass-file /run/secrets/owner-password
```

`--json` puts one object per step on stdout while the human output stays on
stderr, so both can be consumed from the same run:

```json
{"step":"schema","ok":true,"detail":"schema present and migrations applied"}
```

`--non-interactive` never prompts. Missing values produce a single error naming
all of them at once rather than failing on the first. `--tls` is one of them:
it has no safe default, so a scripted run must name the mode, including `none`. Passwords are passed as
files, never as flag values — arguments are visible in the process list.

Other useful flags: `--dry-run` (print every change, make none),
`--skip-public-ready` (staged rollouts where DNS is not cut over),
`--no-build`, `--skip-owner`, `--data-root`, `--proxy-cidrs`.
`bin/install.sh --help` has the full list.

### Diagnosing

```bash
bin/install.sh doctor       # what is broken, and the command that fixes it
bin/install.sh verify       # re-run the readiness checks
bin/install.sh print-env    # resolved configuration, secrets masked
```

`doctor` works with the stack down: it reports what it can reach and names the
API as unreachable rather than failing inside it. It checks every container (a
stopped `auth-login`, `chat-runner`, `chat-sandbox` or `chat-voice` is a warning: only console
sign-in, the chat, its files and programs or speaking are missing) and warns
when a database password is still the published default.

### Locked-out owner

```bash
bin/install.sh reset-owner-password --admin-user ada
```

Sets a new password for an owner who cannot sign in, on the server itself. It
needs no mail server, and it is the way back in for a sole owner when SMTP is
not configured (the sign-in page then says so instead of offering a reset link).
It starts MySQL if it is stopped, stops the API for a moment, because the API
keeps the accounts in memory, and starts again what was running. It needs no
other service: an unhealthy `auth-runner` does not block it. Like a used reset link, it ends that owner's
sessions and open reset links and removes their passkeys, since password sign-in
is refused while a passkey exists. `--admin-user` is required when there are
several owners; the password comes from `--admin-pass-file` or a prompt. There
is no HTTP route for this: whoever controls Docker and `.env` on the server is
the owner of the installation.

### The browser for your agents

```bash
bin/install.sh browser on       # load it, test its sandbox, start it
bin/install.sh browser status
bin/install.sh browser off      # stop it; its logins stay
```

Optional. It adds the compose profile `browser` to `COMPOSE_PROFILES`, writes a token to
`DATA_ROOT/store/browser` and starts one container that shares a network with the API
only. Agents see it after you turn it on in the console. What it needs, how to run it on
a machine of its own and what to sign it in to: [browser.md](browser.md).

### API traffic turned off

```bash
bin/install.sh api-traffic status   # prints "API traffic: On" or "API traffic: Off"
bin/install.sh api-traffic on       # traffic flows again
bin/install.sh api-traffic off      # the global kill switch, as in the console
```

**API traffic: Off** (Access, API keys, Routing) answers every route with 503,
console sign-in included; only `/admin/api/state` stays reachable for a session
that is already signed in. If that session expires or its tab is closed, nobody
can turn traffic back on from the console. `api-traffic on` does it on the
server. `status` only reads. `on` and `off` stop the API for a moment, because
the API keeps the flag in memory, write `versions.api_disabled`, record the same
`admin.api.state` log entry as the console switch (with `"via":"installer"`) and
start again what was running. When the state is already the one asked for,
nothing is stopped. `--json` prints one object with `api_traffic` (`on`/`off`)
and `changed`; `--dry-run` says what `on`/`off` would do and touches nothing.
As with `reset-owner-password`, there is no HTTP route: control of Docker and
`.env` on the server is the proof of authority.

### Notes

- The default data root is `/var/docker_data/<public host>`. Override with
  `--data-root` when running as non-root or keeping data inside the repo for a
  throwaway VM; use a dedicated path for anything real.
- `.env` holds each value on one line. The installer quotes what Compose would
  otherwise change (`$`, `#`, spaces) and refuses the few combinations with `'`
  or a final `\` that no quoting keeps.
- First build pulls `mysql:8.4`, `node:22-alpine`, `node:22-bookworm-slim`,
  `python:3.12-slim`, `python:3.12-slim-bookworm` and, with the Caddy profile,
  `caddy:2`; the Dockerfiles pin each by digest. Expect a few minutes.
- Building the API image typechecks the API and builds the admin console, one
  after the other, and needs about 3 GB of free memory. Later builds reuse the
  layers whose sources did not change.
- Existing secrets are preserved. Mismatched keys, mixed wrapper versions,
  incomplete matrices and multiple active database signers all fail closed rather
  than being rotated or overwritten.
- Keep `AUTH_ENCRYPTION_KEY` backed up. Canonical auth is encrypted with it and
  cannot be recovered without it. It is generated at install time — nothing
  generates one at runtime, and the API container is read-only, so it could not
  persist one if it tried.

## Environment

Prefer `bin/install.sh` to generate `.env`. If you edit manually instead:

1. Copy `.env.example` to `.env` and keep it at mode 0600, out of git.
2. Configure:
   - `DB_HOST/DB_PORT/DB_DATABASE/DB_USERNAME/DB_PASSWORD/DB_ROOT_PASSWORD`
   - `AUTH_ENCRYPTION_KEY` — 32 raw bytes, base64. **Required**; the API refuses
     to boot without it (or its preferred spelling `ENCRYPTION_ACTIVE_KEY`).
     Keyring mode for rotation is `ENCRYPTION_KEYS` + `ENCRYPTION_ACTIVE_KID`
     (legacy `AUTH_ENCRYPTION_KEYS` + `AUTH_ENCRYPTION_ACTIVE_KID`). To replace
     the key, see "Changing the encryption key" in `docs/SECURITY.md`.
   - `INSTALLATION_ID` — UUID. Written by the installer.
   - `DATA_ROOT` for the bind-mount root. Compose mounts `${DATA_ROOT}/store`
     into the API container as `/app/storage` and sets the container's own
     `DATA_ROOT` to that path, so everything the API writes to disk — published
     wrapper binaries and file-transfer payloads (`transfers/`) — lands under
     `${DATA_ROOT}/store` on the host.
   - File transfer: the module switch and its byte/TTL bounds live in the
     console (`versions`), not in `.env`. Expired
     transfer bytes are swept off `DATA_ROOT` by a deadline-driven worker, so
     there is no env knob.
     **`${DATA_ROOT}/store/transfers` must be owned by uid 10001**, the user the
     API container runs as. It is the only path under the store the API *writes*
     to — everything else there it reads, which is why the rest can stay
     root-owned — so on an installation that predates this feature the directory
     does not exist and the container cannot create it. The installer provisions
     it; on an existing box do it once:

     ```bash
     sudo mkdir -p "${DATA_ROOT}/store/transfers"
     sudo chown 10001:10001 "${DATA_ROOT}/store/transfers"
     sudo chmod 700 "${DATA_ROOT}/store/transfers"
     ```

     Skipping this does not break the boot: the module simply refuses every
     upload, with an error naming this fix.
   - `CODEX_AUTH_SUBNET` / `CODEX_AUTH_GATEWAY` if the internal compose bridge
     collides with a local route. Defaults to `172.30.250.0/24`.
   - Admin surface: `/admin/*` is gated by the admin session cookie. The API runs
     no client-certificate check of its own — this server neither issues nor
     verifies certificates.
   - Admin login:
     - `ADMIN_SESSION_COOKIE` (default `codex_admin_session`)
     - `ADMIN_SESSION_TTL_MINUTES` (default 43200; an issued session is clamped
       to 7 days regardless)
     - Admin passwords must be at least 12 characters. That floor is fixed in the
       API and has no env knob.
     - Password recovery uses `PUBLIC_BASE_URL` for the emailed reset link and
       SMTP settings for delivery; reset tokens are single-use and expire after
       one hour. Without `SMTP_HOST` no link is sent: the sign-in page names
       another owner (People) and `bin/install.sh reset-owner-password` instead.
   - Runner knobs: `AUTH_RUNNER_URL` (blank leaves verification unavailable, so
     existing verified auth may still be served but every new canonical-auth
     store is blocked), `AUTH_RUNNER_TIMEOUT`,
     `AUTH_RUNNER_VERIFY_TTL_SECONDS`,
     `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS`, `AUTH_RUNNER_SHARED_SECRET`
     (required whenever `AUTH_RUNNER_URL` is set, and must equal
     `RUNNER_SHARED_SECRET`), and `AUTH_RUNNER_IP_BYPASS` +
     `AUTH_RUNNER_BYPASS_SUBNETS`.
   - Gateway upstream source (provider API keys forwarded 1:1, off until a surface or a gateway key
     selects `upstream`): `GATEWAY_UPSTREAM_REPLAY_BYTES` (8 MiB; a larger upload streams once without
     failover), `GATEWAY_UPSTREAM_MAX_UPLOAD_BYTES` (512 MiB), `GATEWAY_UPSTREAM_CONNECT_TIMEOUT`
     (10 s), `GATEWAY_UPSTREAM_HEADERS_TIMEOUT` (900 s), `GATEWAY_UPSTREAM_BODY_IDLE_TIMEOUT` (300 s)
     and `GATEWAY_UPSTREAM_PRIVATE_HOSTS` (empty; hosts exempt from the private-address guard and
     allowed over plain http, for a self-hosted provider proxy only).
   - Proxy trust: `TRUST_X_FORWARDED` and `TRUSTED_PROXY_CIDRS`. Together they
     decide which peers may speak for the client — they gate `X-Forwarded-For`,
     `X-Real-IP`, `X-Forwarded-Proto` and `X-Forwarded-Host`. Both default to off, so an
     unconfigured server believes no forwarded header at all. Scope the CIDRs
     tightly; anything inside them can claim to be any client. List every proxy or
     CDN in the chain on your side: the last address in `X-Forwarded-For` that is
     not listed counts as the client. Never list a forward proxy on the clients'
     side; a host behind a TLS-intercepting forward proxy is seen with that
     proxy's address, so release its IP binding once after upgrading to 1.0.0.
     Without the bundled proxy and without these two settings, every client
     shares your proxy's address; `bin/install.sh doctor` warns about it.
   - Origin policy: `MCP_ALLOW_REQUEST_HOST_ORIGIN`, `APP_ENV`,
     `PUBLIC_BASE_URL`, `PUBLIC_BASE_URL_REQUIRED` (refuses to build an installer
     command while no base URL is set; request `Host` headers are not validated).
   - Schema: `RUN_MIGRATIONS_ON_BOOT` (default on) applies every pending file
     under `api/src/db/migrations/` before the API opens a listener. Turning it
     off does not turn off the *check* — boot still fails while a migration is
     pending. `MIGRATIONS_LOCK_TIMEOUT` (default 120) bounds the advisory-lock
     wait when several instances boot at once, `MIGRATIONS_DIR` overrides the
     directory for a non-standard layout.
   - Token TTLs: `AUTH_SEED_TOKEN_TTL_SECONDS` (default 900). One-time installer
     tokens are fixed at 1800s in the API and have no env knob.
   - Traffic shaping: the API has no in-process request-rate limiter; configure one at the trusted edge if required.
   - Tracing: `OTEL_TRACES_ENABLED` (default off) turns on OpenTelemetry spans
     over the wrapper config bakery, and `OTEL_SERVICE_NAME` (default
     `codex-orchestrator-api`) names the service. Off means the SDK is never
     imported and no exporter connection exists. Endpoint, headers and sampling
     use the standard `OTEL_EXPORTER_OTLP_*` / `OTEL_TRACES_SAMPLER*` variables
     read by the SDK itself. See `docs/wrapper-v2-architecture.md`.
   - Traffic census: `TRAFFIC_CENSUS_INTERVAL_SECONDS` (default 900, `0`
     turns it off) writes one `traffic census` log line per interval with the
     requests by route and client kind, WebSocket frames, timer ticks, SQL
     statements by the work that issued them, fleet MCP tool calls, Skill reads
     and typed errors by code; `GET /admin/traffic` reads the
     running and the last interval. In memory only. To rank idle traffic, read
     a weekday's lines with `docker compose logs api | grep 'traffic census'`.
     See `docs/interface-api.md` → *Traffic census*.
   - Usage telemetry: ChatGPT refresh obligations run inside the sole API
     owner, using `CHATGPT_USAGE_CRON_INTERVAL` (default 900 seconds) and the
     service's five-minute cooldown. Configure `CHATGPT_BASE_URL` and
     `CHATGPT_USAGE_TIMEOUT` as needed. The former `quota-cron` Compose service
     and standalone quota writer are retired. Missing provider auth leaves
     usage unavailable until seeded; it does not require another container.
   - Debug/ops: `CODEX_SYNC_BASE_URL` (runner probes), `CODEX_DEBUG`, and
     `ENV_FILE` if you keep the env file elsewhere.

### A warning about `ENV_FILE`

Compose reads the env file twice, and only one of those honours `ENV_FILE`.
`env_file:` hands variables to the container, but every key also named under
`environment:` shadows it — and those `${VAR:-default}` expressions, along with
every `${VAR}` in a bind-mount source, interpolate from Compose's own
environment: the shell plus `./.env`, never `ENV_FILE`.

So a raw `ENV_FILE=./.env.local docker compose up` silently resolves
`AUTH_RUNNER_SHARED_SECRET` to empty and mounts the *default* `DATA_ROOT`, which
fails the `wrappers` readiness check with nothing obviously wrong.
The installer, `bin/orchestrator`, and the deploy helper export the whole file
into Compose's environment so the two
agree. If you drive Compose by hand with a non-default env file, do the same.

## Instance management

Run `bin/orchestrator` on the Docker host. It resolves this checkout from its
own location, so commands work from other directories too. Bash, Docker Compose
v2 or newer and a reachable Docker daemon are required; start/status/update also
use Python 3, and mutating commands use `flock`. Setup keeps the existing
installer's prerequisites and flags.

```bash
bin/orchestrator setup                       # guided, resumable installation
bin/orchestrator setup --help                # all installer flags
bin/orchestrator start                       # start existing images; await readiness
bin/orchestrator stop                        # retain containers, networks and data
bin/orchestrator status                      # revision, services, health, readiness
bin/orchestrator status --json               # one JSON object on stdout
bin/orchestrator update                      # GitHub's stable, rebuild and restart
bin/orchestrator status --env-file .env.local
bin/orchestrator start --profile caddy
```

The selected env file takes precedence over shell values for Compose
interpolation and container configuration; its own `ENV_FILE` entry cannot
override the selected path. Relative env-file paths resolve against this
checkout. Env values are read as data without executing shell expressions.
Setup records the bundled TLS proxy choice in `COMPOSE_PROFILES`, preserving
other comma-separated profiles. Existing Caddy containers are detected even
when an older setup did not record that choice. A recorded empty profile list
keeps Caddy disabled even if an old container remains. Explicit `--profile NAME`
enables additional profiles for the command; `stop` covers every instance
profile. All commands use Compose project `codex-orchestrator`.

Setup/start/stop/update share a checkout lock; concurrent mutations fail
immediately. Status is read-only and remains usable while that lock is held.
Status distinguishes `ready`, `stopped`, `partial` and `unhealthy`, with service
states and critical API readiness checks. Retained containers for disabled
profiles are reported separately from configured services and do not block
readiness. A successful command or ready status
exits 0, operational failures or non-ready status exit 1, and invalid arguments
exit 2. Help does not require Docker. `start` does not build images or provision
a database; an incomplete installation should resume `setup`.

### Updating and recovery

`update` fetches the branch `stable` from the checkout's `github` remote, falling
back to `https://github.com/christianreiss/irisfleet.git`. CI moves
`stable` to a commit of `main` once every check has passed for it; `update` never
follows `main` itself. Override the source with `update --repo-url URL`, which
needs a `stable` branch too; neither `origin` nor upstream configuration is
changed. It requires a clean local `main` branch and refuses local commits absent
from the fetched branch, divergence and untracked files. It never stashes,
resets or rebases local work.

A fresh clone of `main` can be ahead of `stable`. `update` then says so and
changes nothing; it works again once `stable` contains that commit.

The command pins the fetched revision, starts MySQL if necessary, fast-forwards
and re-executes the updated CLI under the same lock. The deploy helper builds
images, quiesces writers, publishes wrappers, migrates and starts the replacement.
It then removes the images this installation's update replaced (Compose project
`codex-orchestrator` only) and leaves the Docker host's build cache to Docker,
since other projects on the host share it. The CLI then checks critical
readiness. Updating a stopped instance starts it.

Failures name the stage and the previous and target Git revisions. After a failed
deployment, fix the cause and rerun `update` on the same revision. Your host
backup system owns data recovery. Before choosing an earlier commit, check the cutover phase and
schema compatibility. After replacement startup, preserve accepted work and
repair forward. See [owner cutover and recovery](owner-cutover.md).

## Build and Run

The installer does this. To do it yourself on an installation whose `.env`,
data root and wrapper matrix already exist:

```bash
docker compose up -d --wait mysql auth-runner
docker compose run --rm -T api node migrate.js --init-schema
docker compose up -d --wait --wait-timeout 420 api media-worker slop-worker
docker compose up -d auth-login chat-runner chat-sandbox chat-voice
```

These commands do not generate secrets, build or sign the wrapper matrix, or
import the signing key into the database. On a fresh machine run
`bin/install.sh` (or at least its `secrets`, `urls`, `dataroot`, `tls`,
`wrappers` and `signer` steps); without them `/readyz` reports the signer and
wrapper checks as failing.

The API listens only after it has loaded owner state, which took about two
minutes on a production database. Its healthcheck therefore allows a 300 s
start period before the steady 30 s × 3 probe takes over, and every wait that
starts the API (installer, `bin/orchestrator start`, deploy helper) is bounded
at 420 s, a constant in `bin/lib/instance-compose.sh` rather than an
environment variable. A container that is still starting or restarting at that
point fails the wait.

The media worker mounts only `store/agent-chat` and the Slop worker only
`store/slop/runs` read-write. Both existing subdirectories must be writable
by container UID/GID 10001. The installer and deploy helper prepare the same
paths on a fresh installation and on upgrade. The API keeps the full store;
the Advisor reads only its bootstrap directory from that store.

For normal instance updates use `bin/orchestrator update` above. The lower-level
deploy helper remains available for service-specific or upstream-based delivery:

```bash
scripts/deploy.sh
```

It checks the git worktree, fast-forwards from the configured upstream, checks
that CI passed for the commit, quiesces writers for cutover, builds the compose services, restarts with
`--wait` (bounded by the startup budget above) when supported, verifies MySQL,
`auth-runner` and `/healthz`, scans
fresh logs for critical failures, and removes this installation's replaced images
and the Docker host's build cache older than 24 hours (`--no-builder-prune` keeps the cache,
`--no-cleanup` both). A failed prune is a warning; the deploy has passed by then. Add
`--caddy` when this checkout owns the bundled Caddy profile, `--service api` for
an API-only restart, or `--skip-git` to deploy the checkout as it is, without a
pull.

The deploy builds the commit the checkout holds at once; it does not wait for
CI, which checks the same commit on GitHub after the push. It refuses
uncommitted changes and untracked files (ignored ones are fine) before it
changes anything, also with `--skip-git`. `--require-tested-commit` deploys only a
commit that GitHub's `stable` contains, i.e. one that passed CI, and refuses a
`stable` it cannot fetch; `bin/orchestrator update` passes it.
`--allow-untested-commit` skips both checks. `--stable-url URL` reads `stable` from
another repository, for an installation that follows its own fork. A new wrapper version
is started once on this machine (`cxx --version`) before it is published.

It creates no database dump, storage archive, credential copy or rollback image
tag. Backups belong to the host backup system and git is the rollback: deploy an
earlier commit. `--no-backup` is accepted and ignored; `--backup` was removed.

One exception: an upgrade to 1.0.0 or later cannot be rolled back below 0.9.250
without restoring the database from before the upgrade. Migration 0197 drops
tables and columns that releases up to 0.9.249 read when they start, so such a
release crash-loops on the migrated database. The deploy says so in one line
before it migrates a database that has not reached 0197 yet.

It also publishes the `cxx` wrapper matrix. When `VERSION` in
`wrappers/Makefile` is not yet the served version, it builds all five platforms
in the `wrappers/Dockerfile.build` toolchain container (no Go, make or python
build tooling needed on the host beyond `python3`), embeds the database's single
active signing key and proves every binary carries it, publishes into the
`/app/storage` mount's `wrapper/v2/bin`, recreates the api and checks that
`wrapper_version_codex`/`_claude`/`_grok`/`_kimi` moved. An already-served version is a no-op;
if wrapper sources changed since the served binary's commit without a
`VERSION` bump it warns and continues. `--skip-wrappers` opts out, and the step
refuses to run while a signing-key rotation leaves more than one active key.

- Starts `api`, `auth-runner`, `auth-login`, `chat-runner`, `chat-sandbox`, `chat-voice`, `mysql`, `media-worker` and `slop-worker`. Add `--profile caddy`
  for the TLS proxy.
- API defaults to `http://localhost:8488`.
- Setup wizard: `/admin/setup`. Nine steps from a bare console to a configured
  fleet — infrastructure, owner, engines, accounts, fleet defaults, agent
  rules, modules, collaboration, first host. Only the first two block, and
  progress is saved so an interrupted run resumes from
  the notice on the Overview. See "The first-run wizard" below.
- Admin console: `/admin/` — login-first once admin users exist.
- Runner verification is on by default (`AUTH_RUNNER_URL=http://auth-runner:8080/verify`).
  Leaving it blank keeps existing verified auth readable but blocks every
  canonical-changing store. The API keeps canonical Codex/Claude auth fresh (and
  statically verifies Grok's, whose refresh the server owns) from
  a deadline-driven background worker (probes back off dynamically to `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS`,
  default 6h, and successful gateway traffic counts as verification) instead of
  blocking wrapper startup. Admin seed and admin upload paths
  run through the same strict runner validation as host `/auth` stores.
- `AUTH_RUNNER_TIMEOUT` is the short credential-probe budget (default 8 seconds).
  OpenAI- and Anthropic-compatible generation uses `AUTH_RUNNER_EXEC_TIMEOUT`
  instead (default 600 seconds), bounded by the runner's 600-second maximum.
- Pending migrations are applied at boot, so deploying a version that adds schema
  needs no separate step. API startup fails closed if the required
  `claude_artifacts` table is absent.
- The API does not impose a local request-rate limit.

### Where the schema comes from

The migrations extend an existing schema — 0003 and 0006 carry foreign keys — so
they cannot build one from an empty database. `migrate.js --init-schema` applies
`api/src/db/baseline/schema.sql` first, but only when the database holds no
application tables, and then runs the migrations on top. Against a database that
already has them it reports `skipped` and migrates as usual, so it is safe on
every re-run and against an existing deployment. See `api/src/db/README.md`.

## Optional: bundled Caddy frontend (no existing proxy)

1. Populate the `CADDY_*` variables in `.env` — domain, ACME email, TLS fragment,
   cert/key paths. `bin/install.sh --tls acme|file|selfsigned` does this.
2. Pick a certificate source:
   - **Let's Encrypt / ZeroSSL**: keep `CADDY_TLS_FRAGMENT=/etc/caddy/tls-acme.caddy`,
     set `CADDY_DOMAIN` + `CADDY_ACME_EMAIL`, and make sure ports 80/443 reach
     this host.
   - **Custom cert**: set `CADDY_TLS_FRAGMENT=/etc/caddy/tls-custom.caddy` and put
     `tls.crt` / `tls.key` into `${CADDY_TLS_DIR}` (or point
     `CADDY_TLS_CERT_FILE` / `CADDY_TLS_KEY_FILE` elsewhere).
3. Start with the profile: `docker compose --profile caddy up --build -d`.
   External clients use `https://<CADDY_DOMAIN>`; the API stays on host loopback
   `127.0.0.1:8488`.

Caddy terminates TLS and reverse-proxies everything to the API. It does not
request client certificates. If you put your own proxy in front that does
terminate mTLS, the API does not read any `X-MTLS-*` header it forwards.

### Private CAs and strict TLS clients

Python 3.13+ (whose `ssl.create_default_context()` enables strict X.509 verification) and other
strict OpenSSL clients reject a trust anchor without a critical `keyUsage`
(`CA cert does not include key usage extension`), and a leaf without an
Authority Key Identifier. curl and Go accept both, so the defect only shows up in
strict clients. Whatever CA issues the server certificate needs:

- CA: `basicConstraints = critical, CA:TRUE`, `keyUsage = critical, keyCertSign, cRLSign`,
  `subjectKeyIdentifier = hash`.
- Leaf: `basicConstraints = critical, CA:FALSE`, `keyUsage = critical, digitalSignature, keyEncipherment`
  (RSA; `digitalSignature` alone for ECDSA), `extendedKeyUsage = serverAuth`,
  `authorityKeyIdentifier = keyid,issuer`, and a `subjectAltName` for every name clients dial.

Check a CA and leaf with `openssl verify -x509_strict -CAfile ca.crt server.crt`.

**`--tls selfsigned`** generates exactly that through `bin/lib/selfsigned-tls.sh`.
Installations created before 2026-10-16 have a CA without `keyUsage`; repair one
with either command (idempotent; a compliant set is left untouched):

```bash
bin/install.sh --only tls --force tls --tls selfsigned
# or, directly:
bin/lib/selfsigned-tls.sh check "$DATA_ROOT/caddy/tls"
bin/lib/selfsigned-tls.sh issue "$DATA_ROOT/caddy/tls" <domain> [localhost,127.0.0.1,...]
```

The repair never replaces `ca.key`. It re-signs `ca.crt` from the same key with
the same subject — so its Subject Key Identifier is unchanged — keeps the previous
certificate as `ca.crt.legacy-<UTC stamp>`, and reissues `server.crt` under it.
Clients that still trust the old `ca.crt` keep working exactly as before, and
leaves the key signed earlier still verify against the new `ca.crt`; distribute
the new `ca.crt` to strict clients at your own pace, then restart Caddy
(`docker compose restart caddy`). Minting a different CA key means moving
`ca.key` away first, which breaks trust on every client until they are updated.

**An operator-run CA** (`--tls file`, or a proxy you terminate yourself) is not
generated by this repository and cannot be repaired by it. Apply the same
no-trust-loss rotation in that PKI: re-sign the CA certificate from its existing
key with the same subject and the extensions above, reissue the server
certificate with an Authority Key Identifier, and install it (`--tls file
--tls-cert … --tls-key …`, or in your proxy). Because the key is unchanged, old
and new CA certificates are interchangeable for chain building, so clients can be
moved over one at a time; replace the old certificate in each trust store rather
than adding the new one beside it, since a strict client may pick the
same-subject legacy copy as its anchor. Only minting a new CA key requires
running old and new anchors side by side until every client has the new one.

## Backups

- `scripts/deploy.sh` creates no backups and no rollback image tags. It
  quiesces writers and keeps only private recovery metadata, deleted after a
  verified deploy (see `docs/owner-cutover.md`).
- For external backups, retain the matching database, `.env` (including the
  encryption key every secretbox column depends on), and `${DATA_ROOT}/store`,
  which holds wrapper artifacts and live file-transfer payloads. A database
  dump alone cannot restore those files or decrypt secrets without the key.

## The first-run wizard

After `bin/install.sh` prints `READY`, open `/admin/setup` (the closing message links it). When the installer already created the owner, the wizard starts at Engines; a signed-in admin whose wizard is unfinished and whose checklist still has open items is also redirected there once per browser session. Nine steps:

| Step | What it does | Blocking |
|------|--------------|----------|
| Infrastructure | The six readiness checks, each with the command that fixes it. | **yes** |
| Owner | The one-time first-owner claim; issues the session inline. | **yes** |
| Engines | Codex, Claude, Grok, Kimi: any combination, or none yet. Drives the next step. | no |
| Accounts | One canonical credential per selected engine. | no |
| Fleet defaults | Model and effort — **and the write that activates MCP**. | no |
| Agent rules | The standard rules, plus optional instructions of your own. | no |
| Modules | Projects and Secrets. | no |
| Collaboration | Agent sessions and messaging. | no |
| First host | Optional. Registers a host, prints its installer command and ends in the conversation of the first agent there. | no |

Everything after the owner has **Skip**, because "no" is a complete answer to
most of it; Fleet defaults is the exception, see below. Position is saved server-side, so an interrupted run resumes from
the notice on the Overview; finishing or dismissing hides that notice for good.

### Why "Fleet defaults" is not cosmetic

A fresh install has no fleet client-config row. Without one the managed feature
context reports `config_missing`, and skills, memory, projects and secrets all
resolve disabled *before their own switches are read* — so enabling Projects on
a brand-new install does nothing at all. `POST /admin/model-defaults/codex`
creates that row (so do the engine-specific config store routes),
and the GET happily returns a default that was never persisted, which is how a
console can look configured while every managed feature is dark.

The wizard therefore saves codex defaults whatever way you leave that step (it
has no **Skip**; Back and the step list store them too), including when you answered
"neither" on the engines step: it is about MCP activation, not credentials. If
the row is still missing, the `fleet_defaults` next action keeps the setup
notice on the Overview.

The wizard also saves Claude and Grok defaults when those engines are selected.
Explicit Grok host provisioning creates the Grok defaults if its config row is
missing, preserving any existing operator policy, including during concurrent
provisioning and saves. Reading model defaults alone does not persist them.

### Seeding credentials by hand

After setup, **Accounts → Add account** opens the same panel as the wizard's Accounts
step. Either way:

1. Log into Codex on a trusted machine to create `~/.codex/auth.json`, or have
   an OpenAI / Anthropic API key ready.
2. Paste it, pick the file, or mint a one-time `curl | bash` seed command for a
   machine you cannot paste from.
3. Every candidate is verified against the live provider before it is stored.
   A `pending` or `failed` result is reported as such — the checklist counts only
   verified credentials, so a stored-but-unverified value keeps the step open.

## Installing on a TrueNAS SCALE host

The host installer recognises TrueNAS SCALE / Community Edition and, because `/usr` is read-only and `/home` is `noexec` there, checks the bin directory and `~/.cxx` with a real write-and-execute test before claiming the installer. The recommended setup is root with a per-user bin directory under `/root/.local/bin`. This is a pilot that has not been run on real TrueNAS hardware; TrueNAS CORE (FreeBSD) is not supported. See [TrueNAS SCALE](truenas-scale.md).

## Uninstalling a Host

- Run `cdx --uninstall` on the host. It removes the Codex login and everything
  the fleet wrote, keeps the user's own settings, and calls `DELETE /auth`. See
  [Uninstall](USAGE.md#uninstall--decommission-a-host).

## Security Notes

- Treat `.env`, `storage/` and the MySQL volume as secrets: they hold API keys,
  the encryption key and auth payloads. The installer keeps `.env` at mode 0600.
- Admin login is the operator workflow once users exist. There is no
  certificate-based bypass and no certificate-based gate.
- Forwarded headers (`X-Forwarded-*`, `X-Real-IP`) are trusted only
  when `TRUST_X_FORWARDED=1` and the caller's IP matches `TRUSTED_PROXY_CIDRS`.
  Scope those CIDRs tightly.
- In production keep `PUBLIC_BASE_URL` set.
- If you enable `AUTH_RUNNER_IP_BYPASS`, scope `AUTH_RUNNER_BYPASS_SUBNETS` to
  internal CIDRs only.
- Apart from admin sign-in, the API does not meter request rates. Put traffic shaping at the proxy when
  the deployment requires it.

## Retention maintenance without an additional backup

Deploy the API with `scripts/deploy.sh --service api --skip-wrappers --no-backup`.
A new installation starts with **Automatic deletion** on: 14 days of audit history and
seven days of quota history. An existing installation keeps its setting.
Use **Settings → Retention** to preview and start a guarded history cleanup;
local engine transcripts and host overrides are separate policies.
For initial operator maintenance, the offline command
`node retention-maintenance.js --activate --no-backup` activates the saved policy
and records a resumable guarded run for the next API owner. Repeating it while a
run is active preserves the same run. It also refuses an active API.
For physical table compaction, quiesce the API/worker with the supported cutover
helper, then run `node retention-maintenance.js --compact --no-backup` in the API
image against the same configured database. The offline ownership guard refuses
an active API. Restart the API/worker and check health and auth after maintenance.
No archive is created; deleted history requires existing external backup recovery.

Kimi Code hosts use `ckx`; [the ckx contract](interface-ckx.md) documents the
verified native binary installer and dedicated device login. The server alone
refreshes OAuth. The `/kimi/v1` inference gateway starts disabled and requires
operator opt-in.
