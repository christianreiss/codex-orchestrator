# Usage Guide (Provisioning + Running Codex)

Grok Build is available as `cgx` or `cxx grok …`. Its shared wrapper commands
include sync, status, doctor, update, uninstall, and execute. Native resume uses
`--resume ID-or-title` / `--continue`; `--session-id` creates a new conversation.
Codex lanes and profiles remain Codex-only. See [Grok interface](interface-cgx.md)
for centralized subscription renewal, the private leader, and the model endpoint `/grok/v1/models`.


This doc is the “day 2” guide: how to provision hosts and how to actually run Codex via the baked `cdx` wrapper.

- **Installing the service stack** (Docker, TLS, `.env`, runner sidecars): see `docs/INSTALL.md`.
- **Day 0** — a brand-new installation is walked by `bin/install.sh` and then by the first-run wizard at `/admin/setup`, which covers everything in the "Provision a host" section below in guided form. Use this guide when the wizard is already done, when you skipped a step, or when you are automating.
- **API contracts** (source of truth): see `docs/interface-api.md` and `docs/interface-cdx.md`.

## Roles (who does what)

- **Operator / admin**: provisions hosts in the `/admin/` UI (or admin API), seeds canonical `auth.json`, manages secure/insecure windows, and handles quota / kill-switch policy.
- **Host user**: runs `cdx …` on a provisioned machine to sync auth/config/AGENTS and launch the Codex CLI.

## Preconditions

Before onboarding hosts:

1. The service is reachable from hosts at the public base URL (the same URL shown in installer commands).
2. You can access the admin console (`/admin/`) or have an equivalent admin API workflow.
3. You have a **canonical** Codex `~/.codex/auth.json` seeded on the server.

## Provision a host (operator workflow)

### 0) Seed canonical `auth.json` (one-time, then repeat only to rotate)

On a trusted machine, sign in to Codex once so `~/.codex/auth.json` exists. Then upload it to the server:

- First-run wizard: the **Credentials** step at `/admin/setup?step=auth`.
- Afterwards: **Accounts → Add account**. Both open the same panel — paste the credential, pick the file, or mint a one-time `curl | bash` seed command for a machine you cannot paste from.

Notes:

- This service keeps **one canonical auth** for the fleet. Hosts sync from it via `/auth`.
- If you rotate credentials later, upload a new canonical `auth.json` the same way.
- Every candidate is verified against the live provider before it is stored. `pending` and `failed` outcomes are reported as such, and the setup checklist counts only **verified** credentials — a stored-but-unverified value leaves the step open.

### 1) Create a host + mint an installer token

In the console:

- **Hosts → Add host**
- Enter the hostname (FQDN) and choose the engines, whether the host is trusted, and whether agents may be started on it from the console. **More options** holds temporary hosts, priority (VIP) and a skipped TLS check.
- The installer command is copied to the clipboard automatically when minted (it looks like `curl …/install/<token> | bash`). That one command installs all engines chosen for the host.

Operational reality:

- Installer tokens are **single-use**, expire after a TTL fixed at 1800 seconds in the API (there is no env knob for it), and capture the baked base URL (`Host`/`X-Forwarded-Proto` or `PUBLIC_BASE_URL`).
- Re-registering the same host rotates its API key; older wrappers/tokens keep the old key and then fail authenticated API calls.
- Existing hosts get a fresh installer with **More → Reinstall…** on the host's page. That keeps the current API key, replaces any pending installer token for that host, and copies the new command automatically.

#### Optional: mint an installer token via the admin API (automation)

If you prefer provisioning via API (CI, inventory tooling), the admin endpoint is:

- `POST /admin/hosts/register` with JSON body: `{"fqdn":"host1.example.com","secure":true,"vip":false,"engines":["codex","claude"]}`

Use admin login + session cookie: that is the only admin check the API itself makes.

The admin session is the whole check — this server does not issue or verify client certificates, and the bundled `caddy` profile does not request them. If you front it with a proxy that enforces mTLS, add whatever client credentials that proxy wants to the calls below; the API still requires the session cookie either way:

```bash
BASE_URL="https://codex-auth.example.com"

curl --fail-with-body -sS \
  --cert ./client-admin.crt \
  --key ./client-admin.key \
  --cacert ./ca.crt \
  -H 'Content-Type: application/json' \
  -d '{"fqdn":"host1.example.com","secure":true,"vip":false}' \
  "$BASE_URL/admin/hosts/register"
```

The response includes `data.installer.url`, `data.installer.command`, and installer mode metadata (`data.installer.mode`, `data.installer.label`) so callers can tell whether the command installs Codex, Claude, or both.
Without that proxy in front, drop the `--cert`/`--key`/`--cacert` flags: log in via `/admin` and reuse the session cookie for API automation (see `LOGIN.md`).

For an already registered host, prefer the non-rotating mint endpoint:

```bash
BASE_URL="https://codex-auth.example.com"
HOST_ID="42"

curl --fail-with-body -sS \
  --cert ./client-admin.crt \
  --key ./client-admin.key \
  --cacert ./ca.crt \
  -X POST \
  "$BASE_URL/admin/hosts/$HOST_ID/installer"
```

### 2) Run the installer on the target host

On the target machine (Linux), run the command from the console, for example:

```bash
curl -fsSL "https://codex-auth.example.com/install/00000000-0000-0000-0000-000000000000" | bash
```

For self-signed TLS (or any time you intentionally bypass verification), run:

```bash
curl -k -fsSL "https://codex-auth.example.com/install/00000000-0000-0000-0000-000000000000" | CODEX_INSTALL_CURL_INSECURE=1 bash
```

The `CODEX_INSTALL_CURL_INSECURE=1` part tells the installer to reuse `curl -k` for the wrapper + Codex downloads, matching the `-k` you used to fetch the script itself.

If your fleet is intentionally running with self-signed TLS and you need `cdx` itself to skip verification for `/auth` + sync endpoints, enable “Allow insecure curl (-k)” before issuing or re-minting the host installer. The generated installer command then includes the `curl -k` / `CODEX_INSTALL_CURL_INSECURE=1` form automatically, and the host's signed wrapper config carries `allow_insecure: true` so future sync skips verification too. This is a last resort — trusting the correct CA is strongly preferred.

What the installer does:
- Downloads each enabled signed host config from `/wrapper/v2/config` first and
  stops if their common wrapper version/SHA metadata differs.
- Downloads one platform `cxx`, verifies SHA-256, then installs relative
  `cdx -> cxx`, `clx -> cxx`, and/or `cgx -> cxx` aliases. Existing regular wrapper files at
  those alias paths are replaced atomically during migration.
- Installs system-wide into `/usr/local/bin` by default, using root or
  passwordless `sudo`. Set `BIN_DIR` explicitly for a per-user/custom prefix.
- For Claude-capable hosts, ensures Node.js and npm first. The installer asks
  the OS package manager for the small Node runtime, prefers a managed pinned
  Corepack npm 10.9.2 shim, and uses the OS npm package only as a fallback.
- Invokes `cxx cron install` and `cxx cron run --minimal` once each. From cxx
  0.9.82 the schedule line is kept only on auto-update hosts (nightly); see
  [host runtime policy](host-runtime-policy.md). The coordinator runs every enabled engine tick exactly once, bootstrapping
  Codex and/or Claude Code at the server-selected versions. For a privileged
  system schedule, migration discovers every actual owner in the standard
  cron spools. Strictly validated spool filenames remain eligible when static
  Go `os/user` cannot resolve an NSS/SSSD-only owner; the added
  config-owner/sudo/current/root safeguards still require lookup validation.
  Migration removes only lines ending in an exact managed marker and restores
  every changed crontab plus the new system entry if cleanup cannot complete.
- Prints compact progress and installed versions. A final `READY` with exit 0
  is the success signal; `INCOMPLETE` is non-zero and includes direct retry
  commands. On a terminal with room the same run is one live card instead
  (`Ready`, `Needs attention` or `Incomplete`, with a row per step and engine;
  `docs/terminal-design.md` section 11); pipes, SSH without a TTY and
  `TERM=dumb` keep the `READY`/`INCOMPLETE` lines. The installer does not open
  an interactive engine session.

If the installer reports a conflicting wrapper path, put the selected
`BIN_DIR` first on `PATH` or open a new shell. For an explicit per-user prefix,
for example:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

### 3) Verify the host can sync and run

On the host:

```bash
cdx --version
cdx
```

The installer does not run `cdx` automatically; run it here to sync/auth or to retry after opening an insecure window. The install script prints versions and exits with non-zero status on failure.

## Running Codex (host user workflow)

### Use `cdx` (recommended)

The wrapper is the supported entrypoint because it:

- Pulls/pushes canonical `auth.json` via `/auth`.
- Syncs effective `CODEX_HOME/config.toml` and `CODEX_HOME/AGENTS.md` via `/sync/status` + `/sync/bootstrap` (with fallback to per-surface endpoints). Skills are read through cdx/MCP `skill://{slug}` resources, and the wrapper removes legacy local skill mirrors on upgrade.
- Enforces the server’s quota policy and kill switch.
- Keeps the wrapper and the Codex CLI current through the shared maintenance coordinator: launch-time maintenance on every host, plus, from cxx 0.9.82 and only on auto-update hosts, one nightly `cxx cron run --due` at a stable host-specific minute between 02:00 and 04:59 local (no other schedule; see [host runtime policy](host-runtime-policy.md)). Since cxx 0.8.2 a launch only queues a detached `cxx cron run --due --minimal`; no download, installer, or wrapper re-exec runs inline before or after a session.

Common commands:

```bash
# Interactive Codex (uses the fleet config defaults)
cdx

# Run with a named profile (shorthand for `--profile <name>`)
cdx ultra

# Show the effective lane
cdx lane

# The Spark lane (`cdx lane spark`, `cdx ls`) was retired upstream on 2026-09-29:
# both print a one-line notice and change nothing.

# Select and persist the normal lane (`--persist` is accepted but redundant)
cdx lane normal --persist

# Clear persisted lane preference (host follows inherited/default lane)
cdx lane clear --persist

# Upload a freshly renewed local auth.json after running codex login
cdx auth-upload

# Claude uses the same guarded lifecycle around its native credentials
clx auth-upload

# One-shot, script-friendly execution (managed auth/resource sync still runs).
# NOTE: this is NOT sandboxed to read-only. The wrapper deliberately does not
# force `--sandbox read-only -a untrusted` -- doing so required an approval for
# every MCP tool call, and a headless run has nobody to approve, so it silently
# disabled the whole orchestrator MCP surface. The effective sandbox and
# approval policy are whatever the fleet config.toml pins (`sandbox_mode`,
# `approval_policy`), which on a permissive fleet means full access.
cdx --execute "explain what this repo does in 5 bullets"

# Force IPv4 for wrapper network calls (sync/update/download)
cdx -4

# Wrapper diagnostics
cdx status
cdx doctor

# Apply managed AGENTS.md, config.toml, and the skills fingerprint without launching Codex
cdx sync

# Host-wide (engine-neutral) commands of the shared cxx binary
cxx --version                # wrapper version, commit, and signing-key status
cxx sync                     # sync every installed engine, nothing launched
cxx update                   # self-update the wrapper, then re-exec into `cxx sync`
cxx self-check               # can this binary use the signed configurations of this host?
cxx cron run --minimal       # run the shared maintenance tick now (bypasses the cooldown)
cat ~/.cxx/maintenance.json  # last outcome and next eligible time (matches the final `maintenance:` line in ~/.cxx/cron.log)

# Wrapper-owned command reference (`--help` remains upstream Codex help)
cdx --wrapper-help

# Stable ANSI-free status for logs and narrow terminals
cdx status --minimal
```

Passing flags through to Codex works the same way you’d pass them to `codex`; `cdx` forwards your args to the Codex CLI.

From Codex 0.175.0 `-c/--config` only accepts a fixed set of legacy keys; any other key
(`cdx -c some.other.key=…`) fails with `unknown configuration field … for -c/--config`.
Put such settings in the fleet's native config (console) or in a profile file
`$CODEX_HOME/<name>.config.toml` and run `cdx -p <name>`. Older Codex versions accept any key.
Known Codex subcommands (`exec`, `e`, `review`, `login`, `logout`, `mcp`, `app-server`, `completion`, `sandbox`, `debug`, `apply`, `a`, `resume`, `fork`, `cloud`, `features`, `help`, `agents`, `archive`, `unarchive`, `delete`, `queue`, `plugin`, `remote-control`, `exec-server`, `migrate-rollouts`, `migrate-nfs-db`) are reserved by the wrapper and always treated as commands. If a profile uses one of those names, run it explicitly with `cdx --profile <name> ...`.

`e` is the native alias for `exec`, and `a` is the alias for `apply`.
Codex 0.175.0 removed `apply` (and `a`) and `cloud` natively (they now answer
"unrecognized subcommand"); the wrapper keeps them reserved so older hosts
still work. The replacement `exec --cloud` is refused by `cdx`.
The removed native `mcp-server` command is no longer reserved or supported.
`migrate-nfs-db` execution requires coordinated multi-host SQLite quiescence and is
refused before auth/config work; its native help remains available.

Claude maintenance commands, including `clx purge --dry-run`, preserve native
arguments and use managed auth without creating an interactive fleet session.
Managed Claude starts currently refuse `daemon`, `remote-control` (and its
`rc`, `remote`, `bridge` and native `sync` aliases), `remote-control-only-plugins`,
`self-hosted-runner` and `self-hosted-agent-proxy`, and background starts
(`--bg`, `--background`, `--routine`): these services require their own auth and
child-session lifecycle integration.
The root flags `--cloud`, `--remote` and `--environment` (Anthropic-hosted cloud sessions) and `--desktop` (hands the session to Claude Desktop) are refused as well. Native `--help` remains available (background flags refuse even with `--help`), and fleet `clx sync` still synchronizes
managed content. See [the Claude interface](interface-clx.md#native-command-maintenance)
for the verified compatibility boundary.

`resume` is additionally wrapper-owned: `cdx resume` runs through the full startup lifecycle (auth sync, boot screen, lane model) rather than bypassing it, and `cdx --resume <session>` is an alias for it — upstream `codex` has no `--resume` flag of its own.

### Where files land

`cdx` manages a few host-local files:

- `${CODEX_HOME:-~/.codex}/auth.json` — pulled from the server. A native login
  without `last_refresh` is stabilized once; concurrent requests cannot
  overwrite a newer usable login with a late response unless the API
  definitively rejected that exact candidate and explicitly serves an older
  verified canonical as recovery. Concurrent verified canonical responses
  converge by `last_refresh` instant, with a bounded
  `.cdx-canonical-auth-generations.json` digest ledger distinguishing canonical
  writes from native/local writes. Distinct canonical digests at the same
  instant preserve the first response but fail the invocation as an ambiguous
  ordering conflict.
- `${CODEX_HOME:-~/.codex}/config.toml` — synced from server startup sync (`/sync/status` + `/sync/bootstrap`). Written `0600`, and an existing group/world-readable copy is tightened on the next sync, because the managed MCP entry carries the fleet bearer in its `[mcp_servers.cdx.env]` table. A custom `CODEX_HOME` is a fully managed home and receives the same content (bearer and `auth.json` included); native utilities such as `codex mcp add` do not sync, so isolated CLI checks run there without fleet content.
- `${CODEX_HOME:-~/.codex}/AGENTS.md` — synced from server startup sync (`/sync/status` + `/sync/bootstrap`).
- No local Skill mirror is maintained. `cdx` reads Skills through MCP `skill://{slug}`. `~/.agents/skills`, `${CODEX_HOME:-~/.codex}/skills` and `${CODEX_HOME:-~/.codex}/prompts` belong to the user and are never deleted by the wrapper.

For Claude, `~/.claude/.credentials.json` is the only authoritative local auth
file. The retired `~/.clx/auth/credentials.json` mirror is never read or
written; clx removes a stale copy on its next credential write. clx keeps the
stable generation timestamp in `~/.clx/auth/generation.json`.

`cdx login` / `clx auth login` upload their successful native generation.
`cdx login status` is read-only and cannot acknowledge an old logout marker.
Explicit logout writes durable local intent before native removal, so the next
wrapper start does not silently restore fleet credentials. If another wrapper
session already selected auth, native removal is deferred until the final peer
exits. A changed usable login remains on disk but supersedes intent only after
the server accepts its exact auth+marker snapshot.
All returned server auth is compare-and-swapped against the generation used by
the request. Logout intent clears only after the server accepts the exact auth
generation and exact marker bytes observed before that store; a logout created
while a bounded store/bundle candidate request is in flight blocks at the local
transaction boundary and orders after it. This applies to normal, status,
auth-upload, and concurrent runs.

Every wrapper-launched Codex/Claude child holds a separate shared active-child
lease across `Start`/`Wait`. Native children also inherit duplicate session and
active-child descriptors (including help), so wrapper SIGKILL does not open an
uninstall/logout/write race while the child survives. Canonical writes wait or
skip at the commit boundary; a skip is safe only for a genuinely changed usable
generation, not an unchanged file blocked by an active child.
This protection cannot cover a separately invoked raw `codex`, `claude`, or
`grok` process, so use `cdx`/`clx`/`cgx`/`ckx` consistently on fleet-managed auth homes.
On macOS this matters twice. A raw `claude` with an unlocked login Keychain
moves the login into the Keychain, where clx cannot see it. clx-started Claude
runs behind a private `security` stand-in that keeps the login in
`~/.claude/.credentials.json`. Purge, logout and uninstall delete leftover
Keychain items. See [macOS credential store](interface-clx.md#macos-credential-store-keychain-stand-in).

Grok differs here: `cgx login` runs a dedicated `grok login --device-auth` in a throwaway `GROK_HOME` and uploads that one login, then the server owns refresh. xAI rotates the refresh token on every refresh, so never upload a live `~/.grok/auth.json` that anything else still uses. Each native session receives an access-only credential in an isolated runtime home with an external-auth broker; canonical refresh tokens stay on the server. Owned Grok children inherit the original home's shared session guard, so an orphaned leader or TUI still blocks uninstall until it exits. See [the cgx contract](interface-cgx.md).

## Secure vs insecure hosts (and why it matters)

- **Secure host**:
  - `cdx`/`clx` keep their native auth files on disk between runs.
  - Recommended for most real machines (servers, workstations with proper disk controls).
- **Insecure host**:
  - Every auth-aware cdx/clx process takes a shared session lease keyed to its
    effective auth home. Live API `host.secure` metadata updates only that
    process's durable purge request; requests from concurrent insecure sessions
    remain sticky. `insecure` / `insecure-denied` status without a host block is
    also authoritative. Only the last exiting process purges native credentials,
    regardless of session exit order; an active engine child defers cleanup and
    logout intent is retained. New sessions fail fast while exclusive uninstall
    or logout maintenance is active.
  - Insecure-window policy is enforced on retrieve/sync APIs. `store` candidates
    remain allowed even after both the window and grace close, do not extend the
    window, and still pass all authentication, token, and runner gates.
- New insecure hosts open with a 30-minute provisioning window. After that, access follows the stored sliding window (`insecure_window_minutes`, default 10, clamped 0–480).

If you see failures about an insecure window being closed, that’s not something you fix on the host — an operator needs to open access for the host in the console.

## Updating and rotating

### Update the wrapper / Codex CLI on a host

The shared maintenance coordinator (`cxx cron`, installed by the host
installer) auto-updates the wrapper and the Codex CLI: a `cdx`/`clx`/`cgx`/`ckx`/`cxx`
launch queues a detached tick when one is due, and on auto-update hosts only
(cxx 0.9.82+) one nightly schedule runs between 02:00 and 04:59 local time;
other hosts have no maintenance crontab line
([host runtime policy](host-runtime-policy.md)). Successful work cools down for
15 minutes and failures retry after five. Codex upgrades are installed into private versioned prefixes under
`~/.cxx/engines/codex` and activated atomically, so a running session keeps its
files; a later tick sweeps the store back down to the one selected version. The registered versioned route is
`/wrapper/v2/bin/cxx/{platform}/v{version}/cxx`. Date-versioned shell wrappers are no
longer supported: on their next interactive run they replace themselves with
the plain `cxx` binary, which then fails without a signed config. Such a host
needs a fresh install. You can force an update
check/run:

```bash
cdx --update
```

`cdx --update` (or `cdx update`) verifies the wrapper target's SHA-256, installs it, and re-execs the new binary into `cdx sync` so managed content is written by the new code; it does not install Codex itself. `cxx update` does the same and syncs every installed engine. To pull a pending Codex CLI upgrade right now, run `cxx cron run --minimal`, which bypasses the 15-minute cooldown.

If SSH launches misbehave, run `cdx doctor`. The wrapper reports the SSH environment (local vs. ssh session, `TERM`), config and paths, the Codex CLI and its version, auth, the managed MCP entry in `config.toml`, API reachability and latency, disk, and whether the shared cron schedule is installed.

### Rotate canonical auth (operator)

1. Refresh/sign in on a trusted machine so `~/.codex/auth.json` is updated.
2. Upload the new file under **Accounts** (**Replace credentials** in the account's menu).
3. Hosts pick up the new digest on their next `cdx` run.

## Uninstall / decommission a host

On the host:

```bash
cdx --uninstall
```

This removes Codex-local artifacts and calls
`DELETE /auth?force=1&engine=codex`. On a multi-engine host, `clx` uses
`engine=claude` and `cgx` uses `engine=grok`; an authoritative partial response
removes only the selected alias and engine state, leaving the other aliases,
`cxx`, and the shared cron in place. An authoritative last-engine response decommissions the host and removes
the shared layout. Offline, non-2xx, or malformed delete responses preserve all
shared artifacts. `force=1` bypasses IP binding for the uninstall call.
Uninstall first takes an exclusive maintenance lease for that effective auth
home and refuses while another wrapper process is using it, so it cannot remove
files or registration beneath an active run. Operators can also delete the
whole host from the console.

An uninstall removes what the fleet put on the host and keeps what the user
added:

| Content | Removed | Kept |
| --- | --- | --- |
| Codex `config.toml` | the fleet's settings and MCP entry | MCP servers the user added |
| Claude `settings.json`, `~/.claude.json` | owned keys, permission rules and MCP entries | every other key, rule and server |
| Grok and Kimi `config.toml` | owned keys, and owned MCP entries even if edited | every other key and server |
| `AGENTS.md` / `CLAUDE.md` | the fleet's document | a document edited since the last sync |
| Native memory files | the fleet's reminder block | the user's notes |

A file with nothing left in it is deleted. Each sync records the digest of the
fleet's `AGENTS.md` or `CLAUDE.md`; without that record the file stays. If a
file cannot be cleaned, for example because it does not parse, the uninstall
names it, finishes the rest and exits non-zero. The entry in that file may still
hold the fleet's MCP credential, so remove it by hand.

## Troubleshooting

### Quick debug mode

```bash
CODEX_DEBUG=1 cdx --version
```

This is the fastest way to confirm the baked base URL, wrapper version, and that you’re running the expected wrapper build.

### Common failure modes

- **HTTP 503 / “API disabled”**: the admin kill switch is on (`/admin/api/state`). Only an operator can clear it.
- **HTTP 401/403**: usually a bad API key (wrong wrapper) or an IP-binding mismatch. Operators can re-register the host (rotates API key) or enable roaming IPs.
- **HTTP 429**: a configured upstream provider refused traffic. The orchestrator itself does not generate request-rate-limit responses.
- **TLS/CA failures**: if you’re on an internal CA, ensure the host trusts it (or that the wrapper was baked with the correct CA path). The per-host “Allow insecure curl (-k)” toggle exists as an emergency lever but should not be the steady state; when it is on, the signed wrapper config carries `allow_insecure: true` and sync/wrapper-update HTTPS calls bypass TLS verification.

### What to collect for an operator

From the host:

```bash
cdx --version
CODEX_DEBUG=1 cdx --version
```

From the service:

- Admin **Logs** page for recent `auth.*` and `install.*` events.
- Host row in **Hosts** for pinned IP, roaming flag, insecure window state, and runner state.

Kimi Code is available as `ckx` or `cxx kimi …`. It shares wrapper maintenance,
Skills, MCP and messaging commands, with server-owned refresh and a private
access-only runtime. See [the Kimi contract](interface-ckx.md) for hook delivery
and headless/gateway limits.
