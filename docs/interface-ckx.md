# ckx — Kimi Code fleet wrapper

Kimi is the fourth engine (`kimi`). The wrapper persona is `ckx` (relative
alias of the one `cxx` binary, like `cdx`, `clx` and `cgx`); the managed native
command is `kimi`. The supported CLI is **Kimi Code CLI** (MoonshotAI
`kimi-code`, TypeScript, shipped as a native binary). The archived Python
`kimi-cli` (PyPI, `~/.kimi`) is not supported and is never installed.

Grok (`docs/interface-cgx.md`) is the structural template: Kimi uses the same
server-owned subscription refresh with access-only host projections, native
on-disk Skills, a private managed home and server-polled usage. The
differences are listed under *Intentional deltas*.

The shared model selector offers `d` to save the Kimi model and reasoning effort together as its central fleet default without leaving the selector. Models with no effort send explicit `null`; the existing context-window setting is preserved. Any active Kimi-assigned host may save; host overrides retain precedence. See `docs/interface-cdx.md` for save states and offline behavior.

`cxx doctor` checks the local PATH commands without loading signed config,
contacting the API or starting background services. Its report states that
scope and points to the installed `cdx`/`clx`/`cgx`/`ckx doctor` (all four when
none is on PATH) for API reachability, TLS trust and sync. `cxx doctor --fix`
repairs recognized legacy transition scripts (`INSTALL_MODE=shim` and
`INSTALL_CONTEXT=transition`) when a stale `cdx`, `clx`, `cgx` or `ckx` fails
with HTTP 401 despite a current `cxx`. Update, cron and startup alias
reconciliation publish `cxx` before migrating scripts, including when the binary
is already current. Repair replaces a recognized script only when its sibling
`cxx` targets the running installation; custom launchers and other
installations are preserved. The full engine doctor includes a Launchers row
and suggests the local repair. Run `cxx codex|claude|grok|kimi doctor` for full
engine diagnostics.

## Contract

### Identity

| Item | Value |
|---|---|
| Engine id / constant | `kimi` / `ENGINE_KIMI` (`api/src/util/engine.ts`), `config.EngineKimi` (Go) |
| Label | `Kimi Code` |
| Wrapper persona / alias | `ckx` (versioned `ckx-x.y.z`); `cxx kimi …` |
| Native command / PATH shim | `kimi` → `~/.cxx/native-bin/kimi` → `cxx native kimi -- …` |
| Gateway key prefix | `sk-ckx-` |
| Gateway surface | `/kimi/v1` (OpenAI-shaped). `versions.kimi_api_disabled` is seeded `1` (off): Kimi's terms for subscription-backed third-party gateways are unclear, so the operator opts in |
| Agents document state id | `4` (codex 1, claude 2, grok 3) |
| Receiver protocol id | `kimi-hooks-v1` |
| Activity source | `kimi-hooks` |
| Wrapper config file / env | `ckx.json`, `CKX_CONFIG_PATH`; env prefix `CKX_`; binary override `CKX_KIMI_BIN` |
| Terminal theme colour | Kimi magenta (`#CD79C2`, the left rule and the prefix); the console and the phone app use the same persona set; frontend token `--persona-kimi` |

### Native model capabilities

The fleet registry owns explicit `kimiCapabilities` and effort metadata; the
renderer transports them into each managed native model entry. Kimi otherwise
resolves missing capabilities as no thinking or media support, so a configured
`max` effort alone can silently become `off`.

Per the [official model table](https://www.kimi.com/code/docs/en/kimi-code/models.html),
both K3.1 Pro models and K3.2 Flash require thinking; the other models allow it to be
disabled. All five offered models accept images and video. Coding Highspeed supports
thinking without adjustable effort: its fleet effort list is empty, its default
is null, and obsolete low/high/max settings are removed from rendered native
defaults. These declarations do not verify account or plan entitlement, nor
raise the fleet's configured context limits. The aliases name moving provider
models (`kimi-for-coding` is currently K2.8 Preview, `kimi-for-coding-highspeed`
K2.7 Code Highspeed), so fleet labels stay alias-neutral.

### K3.2 Flash

`k3.2-flash` ([model table](https://www.kimi.com/code/docs/en/kimi-code/models.html),
live since 2026-12-21, read 2026-12-25) is offered as `kimi-code/k3.2-flash`: 1,048,576
context tokens, images and video, tool use, efforts `low|high|max` with default `high`.
Thinking cannot be disabled, so it carries `always_thinking` and a stored thinking-off
control resolves to `high`. Moonshot includes it from the Plus plan (legacy plans: from
Andante). The fleet places it at Tier 2 ([model tiers](model-tiers.md)).

It is a subscription model. The Moonshot API platform names it `kimi-k3.2-flash` and
[does not serve it yet](https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart.md).
The emulated `/kimi/v1` lists and answers `k3.2-flash`; with `source=upstream` the model
list and every request are Moonshot's own, so the id is neither listed nor translated.

### K3 and K3 256K retired

Moonshot lists K3 and K3 256K (`k3`, `k3-256k`) as "retiring soon", without a date
(read 2026-12-25), and named K3.1 Pro as the move. The fleet already retired both: they
left the registry and are `upgradesFrom` of `k3.1-pro` ([model registry](model-registry.md)):

- Pickers, the model-defaults catalog, the signed launch catalog, `/admin/kimi/models`,
  `/kimi/v1/models`, the runner's native model table and the Model Class Check do
  not list them, and the K3 family is not in the tier table.
- Stored selections heal on every read and render: the fleet Kimi config, a host's
  `kimi_model_override` (also as signed in `engine_options.model_override` /
  `kimi_model_override`, which the wrapper uses for portal launches), the gateway default `kimi_default_model` (also what
  `GET /admin/kimi/settings` returns) and the configured-model line of the Model
  Class Check. Writes naming a retired id store `k3.1-pro`. The emulated `/kimi/v1`
  answers a request for `k3` or `k3-256k` with `k3.1-pro` (with or without the
  latest-only policy); `source=upstream` forwards stay 1:1. Stored rows are not
  rewritten. `POST /admin/kimi/models/:model/toggle` takes exact catalog ids only, so
  `k3` is a 422 rather than a toggle of K3.1 Pro.
- Efforts carry over: both retired models and K3.1 Pro use `low|high|max`. K3.1 Pro
  always thinks; a stored `thinking.effort = "off"` or `thinking.enabled = false` is
  transported unchanged and the native catalog's `always_thinking` resolves it to the
  model default (`max`), covered by the native-consumer test. The gateway sends no
  thinking control.
- Context: K3.1 Pro's native window is 1,048,576. A healed `k3-256k` keeps 262,144
  when no window was stored (`KIMI_RETIRED_CONTEXT_WINDOWS`); an explicitly stored
  window wins.
- Stored native settings drop the managed `models."kimi-code/k3"` and
  `models."kimi-code/k3-256k"` entries (the fleet no longer renders their provider
  fields). In the subagent pool, `secondary_model.default_model`, the older `model`
  and the keys of `secondary_model.models` (the model aliases) move to
  `kimi-code/k3.1-pro`; when that entry already exists it wins and the retired one is
  dropped. The hint texts are never changed. Without this an alias has no model
  entry: Kimi Code 2.10 refuses to start a session, 2.11 fails every subagent on it.
- Tier: healed selections are Tier 3. Operator placements stored for the retired
  ids are ignored. There are no Kimi `version_overrides` for models.

**Open operator decision:** the official model table names the provider default
effort `high` for K3.1 Pro and K3.1 Pro Highspeed and `max` for `kimi-for-coding`.
The fleet registry, which is rendered as native `default_effort` and as
`[thinking] effort` (which outranks the model's `default_effort`), keeps the
inverse (`max` and `high`). The table also lists up to 1,048,576 context tokens
for `kimi-for-coding`, while the fleet caps it at 262,144. Neither value changes
without an account catalog or an operator ruling
([engine maintenance report](reports/engine-maintenance.md#kimi-code)).

### Effort validation

New writes through both generic config preview/store and model defaults reject
unsupported efforts with 422. Structured `reasoning_effort` accepts the selected
model's adjustable levels. Native `thinking.effort` accepts those levels plus
`on`/`off`, which are transported unchanged; `thinking.enabled` is preserved.
Pro's native thinking-only rule still prevents disabling thinking. Conflicting
structured/native effort controls are rejected on new writes. The defaults API
replaces an earlier native effort when explicitly editing the structured control.
Without an explicit host effort, host rendering preserves native defaults.

Stored reads heal only known obsolete Highspeed levels and keep structured
precedence for old conflicting controls in the projection. Other invalid effort
values remain visible for correction with `validation_error`; the stored body,
hash and authored JSON are never rewritten by a read.

Custom aliases and explicit native `models.<alias>.overrides` survive rendering.
Overrides retain native precedence, including capability and effort overrides.
Offline tests execute the pinned upstream catalog/thinking functions against
rendered model records, covering real effort resolution and media flags; source
digests and license are recorded in `api/test/fixtures/kimi-native-2.6/`.

### Database (migration `0130_kimi_engine.sql`)

- `hosts`: `kimi_client_version VARCHAR(64)`, `kimi_client_version_override VARCHAR(64)`,
  `kimi_wrapper_version VARCHAR(64)`, `kimi_auth_digest VARCHAR(128)`,
  `kimi_model_override VARCHAR(128)`, `kimi_reasoning_effort_override VARCHAR(32)`,
  `kimi_last_refresh VARCHAR(100)` — all NULL, same shape as the `grok_*` columns.
- `kimi_auth_refresh_state`: identical columns to `grok_auth_refresh_state`.
- `kimi_usage_snapshots` (PK `account_id`): `plan_name VARCHAR(128)`,
  `plan_fetched_at`, `plan_error_code VARCHAR(48)`,
  `five_hour_used_percent DOUBLE`, `five_hour_resets_at`,
  `weekly_used_percent DOUBLE`, `weekly_resets_at`,
  `month_total_used_percent DOUBLE`, `month_total_resets_at`,
  `month_code_used_percent DOUBLE`, `month_code_resets_at`,
  `extra_usage_json TEXT`, `fetched_at`, `checked_at NOT NULL`,
  `error_code VARCHAR(48)` (timestamps `VARCHAR(100)`).
- `versions` seed rows: `api_surface_backend_kimi = kimi`, `kimi_api_disabled = 1`.
- Code-created `versions` keys: `kimi_engine_disabled`, `kimi_models_disabled`,
  `kimi_default_model`, `client_version_kimi`, `client_version_lock_kimi`,
  `wrapper_version_kimi`, `wrapper_sha256_kimi`, `wrapper_url_kimi`, runner state
  `*_kimi`, `kimi_engine_destroy`, `owner_engine_actor_kimi`.

### Canonical auth payload (server-side, secretbox-encrypted)

```json
{
  "kimi_code": {
    "access_token": "…", "refresh_token": "…",
    "expires_at": 1762950000, "expires_in": 900,
    "scope": "kimi-code", "token_type": "Bearer"
  },
  "device_id": "<as minted in the seeding login's KIMI_CODE_HOME/device_id>",
  "oauth_host": "https://auth.kimi.com",
  "base_url": "https://api.kimi.com/coding/v1",
  "last_refresh": "RFC3339"
}
```

- Both official regions are supported: `auth.kimi.com` + `api.kimi.com/coding/v1`
  (default) and `auth.kimi.ai` + `api.kimi.ai/coding/v1` (global). The server
  and the runner refuse any other OAuth host or base URL; the wrapper also
  refuses a mixed pair and any pair other than these two with
  `kimi_endpoint_unsupported` (`kimi/runtime.go` `runtimeAuth`). kimi-code derives
  a scoped credential key for every endpoint except the default one
  (`resolveKimiCodeRuntimeAuth`: `oauth/kimi-code-env-<sha256(JSON.stringify({oauthHost,baseUrl}))[:16]>`),
  so for the global region the wrapper and runner write the identical
  access-only projection both as `credentials/kimi-code.json` and under the
  scoped key, and the provider's `oauth.key` names the scoped key. For the
  supported `.ai` pair it is exactly
  `oauth/kimi-code-env-0e4f99c69cc27850`, stored as
  `credentials/kimi-code-env-0e4f99c69cc27850.json`.
- `device_id` is stored as minted by kimi-code (`identity.ts`, a UUID); refresh
  sends `X-Msh-Platform: kimi_code_cli`.
- Seeding always uses a dedicated device login in a throwaway `KIMI_CODE_HOME`
  (`ckx login` / seed script), then uploads `credentials/kimi-code.json` plus
  `device_id`. The seeding home is deleted afterwards so exactly one refresher
  (the server) holds the refresh token.
- Refresh (server only, `kimi-auth-owner.ts` on the state machine shared with Grok, `refresh-owner.ts`): `POST {oauth_host}/api/oauth/token`,
  form `client_id=17e5f671-d194-4dfb-9706-5516cb48c098&grant_type=refresh_token&refresh_token=…`,
  headers `X-Msh-Platform: kimi_code_cli`, `X-Msh-Version`, `X-Msh-Device-Id: <device_id>`,
  `X-Msh-Device-Name`, `X-Msh-Device-Model`, `X-Msh-Os-Version`. The response
  rotates the refresh token (a response without `refresh_token` is an error).
  The owner refreshes when fewer than `max(300 s, expires_in/2)` remain, fenced
  by `kimi_auth_refresh_state` exactly like Grok, including the renewal from a
  staged replacement whose access ran out while the runner was away. Replaced logins are deleted
  after 7 days.
- Host projection (served by `/auth` retrieve and the communicator) drops the
  refresh token and pins expiry to zero:
  `{"access_token":"…","refresh_token":"","expires_at":0,"expires_in":0,"scope":"kimi-code","token_type":"Bearer"}`
  plus `device_id`. With `expires_at == 0` the CLI never refreshes on its own and
  re-reads the file on every request; on a 401 it fails with "has no refresh_token;
  re-login required" without tombstoning the file. The wrapper rewrites
  `credentials/kimi-code.json` whenever the canonical access token changes.

### Host files (private managed home, `KIMI_CODE_HOME`)

| File | Owner | Content |
|---|---|---|
| `config.toml` | fleet-owned paths, user keys preserved | `default_model`, `default_permission_mode` (`manual`/`yolo`/`auto`), `telemetry=false`, `auto_session_title=false`, `disable_feedback_survey=true`, `[providers."managed:kimi-code"]` (`type="kimi"`, `base_url`, `oauth={storage="file",key="oauth/kimi-code"}`), `[models."kimi-code/<id>"]`, `[thinking] effort`, `[[hooks]]` for the receiver, `[mcp] startup_wait_ms = 5000` when unset (see below) |
| `credentials/kimi-code.json` (0600) | wrapper | access-only projection above |
| `device_id` (0600) | wrapper | canonical `device_id` |
| `AGENTS.md` | wrapper | private per-launch copy of fleet instructions plus the current launch identity (digest in `~/.ckx/state`, the Kimi state dir mirroring Grok's `~/.cgx/state`) |
| `skills/` | wrapper (`skillstore`) | native fleet Skills (`kimi_skills` bundle field, `/skills?engine=kimi`) |
| `mcp.json` | wrapper | `{"mcpServers":{…}}` with the fleet MCP and `cxx-agent` |

The private home is removed after the launch. Native data that must outlive it
is a symlink into the durable base home (`~/.kimi-code`, or the user's own
`KIMI_CODE_HOME`): `sessions/`, `skills/`, `agents/`, `store/`, `blobs/`,
`cache/` and `worktrees/`. Kimi creates the git worktrees of `kimi -w [name]`,
TUI `/worktree` and "Move current" under
`$KIMI_CODE_HOME/worktrees/<repo-key>/<name>` and keeps them after the session
by default. Kimi realpaths that parent before `git worktree add`, so git
records the base-home path, and a worktree with uncommitted changes survives
removal of the private home.

Kimi waits at most `[mcp] startup_wait_ms` (default 2000) for the initial MCP
servers and then fixes a new session's top-level tool list; a resumed session
restores that list. A model without the `dynamically_loaded_tools` capability
cannot call the tools of a server that connected later for the rest of the
session, which would leave a session without the fleet MCP or `cxx-agent`
(`agent_listen`, `agent_task_result`, ...). The fleet renders explicit model
capabilities without that capability. The wrapper therefore writes
`startup_wait_ms = 5000` into the private `config.toml` of each launch when the
merged config has no such key. An authored value, zero included, is kept, and
`KIMI_MCP_STARTUP_WAIT_MS` outranks both natively. The base-home `config.toml`
is not changed. A dead user MCP server delays a start by at most 5 s. Clients
older than 2.9.0 ignore the key. Per-server `deferred = false` is not rendered:
it changes how a model with dynamic tool loading discloses a tool that is
already in the baseline (`select_tools`), not whether a late server joins it.

Process environment for every managed start: `KIMI_CODE_HOME=<private home>`,
`KIMI_DISABLE_TELEMETRY=1`, `KIMI_CODE_NO_AUTO_UPDATE=1`.

### Host config (signed `/wrapper/v2/config`)

- Engine enums include `kimi`; options carry `kimi_model_override` and
  `kimi_reasoning_effort_override` (`low|high|max` for models with adjustable
  effort; Coding Highspeed has none).
- Sync bundle field `kimi_skills` (same item shape as `grok_skills`).

### CLI installation

`https://code.kimi.com/kimi-code/binaries/<version>/manifest.json` →
`platforms["<os>-<arch>"]` (`linux-x64`, `linux-arm64`, `darwin-x64`,
`darwin-arm64`; the manifest also lists `win32-x64` and `win32-arm64` with
`kimi-code-win32-<arch>.exe`, which the installer can resolve and store as
`kimi.exe` although Windows is not a supported platform yet) `.filename` and
`.checksum` (sha256 hex). Download
`…/binaries/<version>/<filename>` (bare binary; the host redirects to
`cdn.kimi.com`), verify sha256, install to `~/.cxx/engines/kimi/<version>/kimi`,
probe `kimi --version`, prune with `enginestore`. Latest pointer:
`https://code.kimi.com/kimi-code/latest` (plain text). Unlocked hosts
(`client_version_kimi=latest`) resolve the target through that pointer
(`client-versions.ts`), so they install the current stable release on the next
`ckx update`. The `2.5.3` constants (`PinnedVersion` in the wrapper,
`KIMI_MIN_CLIENT_VERSION` in `kimi-auth.ts`) are only the first-launch install
version and the wrapper/API floor, not the version fleet hosts run; the API
constant also doubles as the `X-Msh-Version` header, so it deliberately stays.
No Node runtime is required.

During `ckx update` and scheduled maintenance, `/cron/check` can omit
the native target when it returns `no_update`. The wrapper retains a supported
installed version and uses its minimum only to repair a missing or unsupported
CLI. An explicit `update` needs a concrete target. A lower supported version
can be selected by an exact pin. A disabled update or an operator-supplied
binary path skips native installation. Unlike Grok, Kimi does not reinstall
the version it already has unless an exact pin asks for it: Kimi is outside
the [Linux engine libc selection](OVERVIEW.md#linux-engine-libc-selection), so
a same-version run has no libc variant to reconcile. Both rules exist twice,
for `update` and the host maintenance run (`install` in
`cmd/cxx/engine_ops.go`) and for launch-time maintenance (`InstallWanted` in
`internal/app/{grok,kimi}/core.go`).

`ckx` shares the root-in-another-user's-home guard and the root-owned config
repair with the other personas (`~/.kimi-code`, `~/.ckx` and a
`KIMI_CODE_HOME` inside `HOME` are among the repaired paths); see
[interface-cdx.md](interface-cdx.md) beside `cxx native-entry`.

### Quota-aware provider choice

An interactive `ckx` start can keep its engine or choose another eligible
provider when its pool is under quota pressure. “Remember today” applies only
to later `ckx` starts on this computer, until local midnight. A switch opens a
fresh session after the source lease is released.
`ckx run --quota-choice-reset` clears the saved choices of all four aliases.
See the [selection and quota rules](interface-api.md#provider-quota-recommendation).

### Usage and quota

Server-side, per account: `GET {base_url}/usages` with
`Authorization: Bearer <canonical access token>`. Response
`{usages:{limit_5h,limit_7d,limit_month_total,limit_month_code:{used_ratio,reset_time}}, …}`
(`limit_7d` exists only on legacy plans). The 5 h window is the short quota
window and the 7 d window the long one, so Kimi takes part in quota
observation, `quota_get` and warnings like Codex and Claude. At the fleet limit
`ckx`, like `clx` and `cgx`, only warns: `quota_hard_fail` refuses a start in
`cdx` alone. Server-side runs (emulated gateways, runner work) honour it on Kimi
accounts too: they skip one at its limit (`server-account-lease.ts`).

### Native argument boundaries

The wrapper keeps values opaque at the scope where the native parser reads them,
including `provider catalog list --filter/--url` and `provider catalog add
--api-key/--default-model/--base-url/--url`. Command- or flag-shaped values do not
become a managed sign-in, resume, help, model or permission instruction.
Hidden native `-r`/`--resume [id]` aliases select a session, and `-C` means
continue, not change directory. Native `--yes` and `--auto-approve` alias
Ask When Needed (`--yolo`), not Never Ask (`--auto`).

The hidden `server` command (absent from root help) keeps the full `web` option
set (`--port`, optional `--host [host]`, variadic `--allowed-host <host...>`,
`--log-level`, `--web-title`, `--rc/--remote-control`, `--open`, `--json`, ...)
with children `rotate-token`, `kill` and the hidden internal
`ensure-daemon [--probe]`; `install-app` is a hidden command. The scoped tables
follow those arities, so values spelled like a command or flag (`-p server`,
`--web-title server`, `server --web-title kill`) stay values. `server`, `web`,
`rc`/`remote` and `app` stay refused by command name.

Native `exec-server` (including `--listen stdio`), remote environment selection
with `--environment`/`--environment-cwd`, and the native-only
`__plugin_run_node`/`__update_download` helper processes are refused before
configuration or account admission. These independent processes do not inherit
the proven managed auth, receiver and teardown lifecycle. Native `--help`
remains available; recognized helpers are never started as managed sessions.
Ordinary native `upgrade`/`update` remains owned by `ckx update`. Kimi reports
bare `setup` and `install` as unknown commands; the wrapper passes those words
through, including when they are values for `--prompt`.

The hidden root options `-w`/`--worktree [name]` (optional value; creates or
enters a managed git worktree, see Host files) and `--worktree-base <ref>`
(required value) are tabled, so `kimi -w server` names a worktree `server` and
`kimi --worktree-base rc -w` uses `rc` as the base ref; neither is refused as
the `server`/`rc` service. A following flag is not the optional `-w` value
(`kimi -w -p server`). Native refuses `-w` with `-S`/`-c`/`--environment` and
`--worktree-base` without `-w`. An account-switch restart therefore drops both
options with the initial prompt and session choice: `-S <id>` alone resumes
the session and switches into its worktree.

Kimi Code 2.11.0 takes an optional `-p`/`--prompt [prompt]` value and adds the
prompt sources `--stdin` (flag) and `--file <path>`. The token after `-p` is the
prompt, even one naming a command (`-p server`), with one exception: a dash
token in argv that also carries `--stdin` or `--file` is an option, so
`-p --file server` names a prompt file. Without a source, 2.11.0 cannot run a
bare `-p` followed by an option (help and version aside), so the wrapper keeps
the reading of 2.10.0 and older, where `-p --resume` or `-p "- fix it"` is
prompt text. `doctor path [--fix]` is tabled under `doctor`. `--debug-endpoints`, gone
from 2.11.0, is no longer tabled; on older hosts an untabled flag parses the
same way, and `web`/`server`/`rc` are refused anyway.

The checked-in help snapshot
(`wrappers/cxx/internal/nativeargs/testdata/kimi-help.json`) records actual 2.11.0
output (binary SHA-256
`6c2beb8e2c9aa8f5e98e5d0aca1be6e760a489943ad859946ae5bb61939210f6`, source
commit `5ee2c92e37516b7cb4dbc3315d1e6de9959caee2`) plus separately labeled
hidden option and command evidence (`hidden_source_options`,
`hidden_source_commands`). The hidden `--socket`/`--managed-by` options of
`web`/`server`/`rc` are deliberately not tabled: those commands are refused by
name before any option is read.
`NATIVE_KIMI_ORACLE` enables a safe live-help comparison in the Go suite; neither
the snapshot nor that probe proves a live account's model entitlement.

### Non-interactive use (runner, host daemon, Wake)

`kimi -p "<prompt>" --output-format stream-json [-m <alias>] [-S <session>]`.
Prompt mode already runs in Never Ask mode: Kimi rejects `-p` combined with
`--auto` (`Cannot combine --prompt with --auto.`), so headless starts never pass
`--auto`/`--yolo`.

How the prompt reaches Kimi depends on the installed release
(`wrappers/cxx/internal/kimi/prompt.go`, `PromptArgs`):

| Kimi Code | Native form | On the command line | Limit |
| --- | --- | --- | --- |
| 2.11.0 and newer | `-p --stdin`; `-p --file=PATH` (private 0600 file) for the reboot continuation in tmux, whose stdin is the terminal | no | none in the wrapper |
| older, prerelease | `--prompt=<text>` | yes, of the native `kimi` process | 100000 UTF-8 bytes |

2.11.0 made the value of `-p` optional, so `-p "- item"` fails there with
`unknown option`; `--prompt=<text>` works in both. Worker, daemon, reboot and
`--execute` turns always hand the prompt to `cxx kimi` on stdin or in that file.
`cxx kimi` probes the version anyway and builds the older form only when it needs
it. The words of `ckx --execute` are arguments of `ckx` itself and stay readable
there. Native arguments you pass yourself through the `kimi` command are not
rewritten. On an older release the prompt is readable in `/proc/<pid>/cmdline`
by every local user while the turn runs, unless `/proc` is mounted with `hidepid`
(`docs/SECURITY.md`).

The server still rejects more than **100000 UTF-8 bytes** (not characters) at
daemon/Wake admission (`assertHeadlessPrompt`), because it does not know which
release will run the prompt. The wrapper (`checkKimiPrompt`) checks the rendered
prompt, with delivery framing and titles, and refuses more than that before
native execution unless the installed CLI proves to be 2.11.0 or newer. The
gateway has no such limit: the runner image pins 2.11.0 and uses `-p --file`.
Where the limit applies, a 25000-emoji prompt is exactly 100000 bytes and 25001 is
rejected. Kimi also rejects `-p` with `--plan`. The server returns
`422 permission_mode_engine_unsupported` for daemon plan starts; wrappers reject
stored Kimi plan operations before execution, never dropping the constraint.

Native session ids have the form `session_<UUID>` (keep the prefix everywhere:
resume `-S session_<UUID>`, transcript checks, server native-id validation).
Store layout: `$KIMI_CODE_HOME/sessions/wd_<cwd-slug>_<sha12>/session_<UUID>/state.json`
plus `agents/main/wire.jsonl`; the bucket is derived from the project root, so
worktrees share the main checkout's bucket. The final stream-json `meta` event
`session.resume_hint` carries `session_id` and the resume command. stream-json
reports no token usage and no stop reason. Hook stdin `prompt` is an array of
content parts (`[{"type":"text","text":"…"}]`), not a string.
Exit 1 with a one-line `error:` on stderr on failure. stdout begins with
`{"role":"meta","type":"system.version","version":"…"}`.

Exit code 4 (session held by another process) has no special handling: the
receiver resumes sessions with `-p … -S <id>` (agentbus `worker.go`; the reboot
path also passes `-S`) and treats any non-zero exit as a failed run. Nothing
prevents the receiver from targeting a session that a live interactive process
holds.

### Fleet Advisor

Kimi sessions use the same Fleet Advisor tools as every engine: `advisor_ask`
(`question`, optional `kind` verify|tier_check|classify|general, optional
`transfer_ids`, optional `context` `["transcript", "git"]`, optional
`engine`/`model`/`effort`, optional `advisor_session_id` for a follow-up, optional
UUID `client_message_id`, generated per call when omitted), `advisor_close` and
`advisor_status` (`wait_seconds` 0-25 waits for the answer and returns it in full).
They are served by the session's `cxx-agent` stdio server (cxx 1.1.9+ for `context`
and `effort`) and post to `advisor/ask|close|status` under the session's
agent-messaging routes; answers arrive as ordinary peer messages headed `ADVISOR/1`.
Kimi delivers a message only at turn end (see [engine-parity.md](engine-parity.md),
Fleet Advisor answers inside a busy turn), so a Kimi caller that needs the answer before going on waits
with `advisor_status` and `wait_seconds`; the `advisor_ask` result's `next_step`
says so. For `context:
["transcript"]` the cxx-agent reads this session's `agents/main/wire.jsonl` (see
above), keeps only user and assistant text plus tool calls and results, redacts
secrets and uploads the newest ~200 KB as a transfer. The managed `## Fleet Advisor`
block is withheld while the installed cxx or an executing host daemon's private
copy is older than 1.1.9.

A Kimi **advisor** (the advisor container runs Kimi for the turn) is bound by the
100000-byte admission limit above. A question over 80000 UTF-8 bytes is stored by the
server as a 6-hour transfer that the prompt names, instead of being cut; with File
Transfer off that ask returns 422 `advisor_question_too_large`. Effort for a Kimi
advisor: see [engine-parity.md](engine-parity.md) (Fleet Advisor effort).
See [interface-api.md](interface-api.md#fleet-advisor).

### Per-launch identity

`agentportal.AppendKimiIdentityArgs` writes the current launch identity into
`AGENTS.md` inside the **private per-launch `KIMI_CODE_HOME`**. It replaces only
the delimited `cxx:launch-identity` block, preserving the copied fleet document;
argv stays unchanged. It works for new and resumed sessions. `--agent-file`
binds an agent at session creation and cannot be combined with `-S`, so it is
not the identity transport. The durable base-home instructions are never
replaced by another session's identity.

### Receiver (`kimi-hooks-v1`)

Kimi has no idle-session injection channel (no MCP Channels, no App Server
queue, ACP is client-driven). Delivery uses native hooks that the wrapper
writes into `config.toml`:

- `UserPromptSubmit`: stdout is appended to the turn's context. Payload carries
  `session_id`, `cwd`, `prompt`; fires in TUI and `-p` mode.
- `Stop` (blockable): when queued peer messages exist the hook blocks the stop
  and returns them as the continuation message, so the model handles them
  before ending the turn.
- Model-initiated `agent_listen` stays available.

To read a peer digest, follow each `next_after` cursor with `agent_digest_get`.
A page carries up to 12,000 bytes of UTF-8 JSON text. Fetch an entry marked
`content_omitted` with `agent_message_get` using its `id`.

Full managed hook table (`internal/kimi/runtime.go`, `[[hooks]]`, each
`timeout = 30` unless noted; executable is the running cxx binary, shell-quoted):

| Event | Command suffix | Purpose |
|---|---|---|
| `UserPromptSubmit` | `agent poll --hook UserPromptSubmit --dialect kimi` | Peer/portal ring and turn activity |
| `Stop` | `agent poll --hook Stop --dialect kimi` | Block to continue pending peer/portal work, otherwise idle |
| `SessionStart` | `agent native-session` | Bind the native `session_<UUID>` to this launch |
| `TurnStarted` | `agent activity-event` | Working |
| `PreToolUse` | `agent activity-event` | Working/tool activity |
| `PostToolUse` | `agent activity-event` | Working/tool completion |
| `PostToolUseFailure` | `agent activity-event` | Working/tool failure |
| `PermissionRequest` | `agent activity-event` | Waiting for approval |
| `PermissionResult` | `agent activity-event` | Working after approval result |
| `StopFailure` | `agent activity-event` | Idle after stop failure |
| `StopFailure` | `agent watchdog-event` (`timeout = 10`) | Capacity failure to the watchdog; quota exhaustion marks the account |
| `Interrupt` | `agent activity-event` | Idle after interruption |
| `SessionEnd` | `agent activity-event` | Idle at session end |

Only the root agent's hooks count. Kimi 2.11.0 and later send `agent_id` with
every agent-level hook: `"main"` for the root, the subagent's own id (such as
`agent-0`) inside a subagent. 2.10.0 sends it only with the permission hooks,
and session-level hooks (`SessionStart`, `SessionEnd`) never carry one. For Kimi
an empty id or `main` is the root turn (`agentportal.SubagentHook`); for every
other engine any id is a subagent. A hook with another id reports no activity,
moves neither the turn proof nor the idle point of an account switch, rings no
pending message, blocks no `Stop` and sends no watchdog or quota report. A
subagent's `Stop` fires while the root turn still runs; a release that names no
agent there cannot be told apart and still reports the root idle until the next
hook.

The two poll commands are:
`cxx agent poll --hook UserPromptSubmit --dialect kimi` and
`cxx agent poll --hook Stop --dialect kimi`. The `kimi` dialect maps the
existing Claude ring onto Kimi's hook protocol: `UserPromptSubmit` prints the
pending-message notice as plain text on stdout and exits 0; `Stop` with pending
deliveries prints the continuation text on stderr and exits 2 (block);
nothing pending, or any error, is an empty exit 0 (Kimi hooks fail open).
A blocking `Stop` reports no turn activity (the turn goes on, and its
continuation starts with `TurnStarted`); only a `Stop` that lets the turn end
reports idle. `SessionStart` is awaited before the session settles, so
`agent native-session` latency adds to startup.

A blocking `Stop` starts one continuation turn. Kimi calls `Stop` again at the
end of that turn with `stop_hook_active: true` and ignores any block there. The
`kimi` dialect treats that `Stop` (boolean `true` only) as a turn end: it prints
nothing, exits 0, reports idle and leaves pending mail unrung, so its
once-per-message ring and Stop chain step stay available for the next prompt or
`Stop`. The interactive TUI runs the continuation turn. In `-p` mode the process
can exit before it (and may not call `Stop` or `SessionEnd` at all), so a headless
run relies on neither hook for its idle report. The worker, the host daemon and a
headless reboot mark their runs with `CXX_AGENT_HEADLESS_TURN`; there `Stop` never
blocks, because the last message of the run is the answer its caller stores. In any
other `-p` run a blocking `Stop` can spend that message's Stop ring without the model
seeing it. Either way the message
stays queued in the mailbox for a later prompt or `agent_listen`. A callback
marker and process exit are no delivery acknowledgement: work still needs its
ordinary durable claim and explicit result. The opt-in
`TestKimiNativeHooksCanary` (`CXX_KIMI_CANARY_BIN` names a real binary; loopback
provider, temporary home) checks that the provider receives the
`UserPromptSubmit` ring and a later request carrying the blocking `Stop` hook's
stderr, and that `UserPromptSubmit` and `Stop` name the root agent as `main`
(2.11.0 and later); use a canonical absolute temporary directory for it. A
release whose `-p` run exits before `Stop` fails its last check, after the
identity checks.

`UserPromptSubmit` also carries the credential notice (for
example "now runs on account …" after an account switch) when the mailbox is
empty.

The same ring includes operator portal deliveries via mailbox entries with
`source: "portal"`, independently of peer messages. `agent_message_get` shows a
listed one without acknowledging it. `agent_listen` reads the
original through `agent_receiver_*` and acknowledges presentation; a ring is
not an acceptance or completion receipt. Poll hooks fail open on errors, and
an already announced portal delivery does not repeatedly block Stop.

The Kimi receiver sends activity reports only when its registration grants
`capabilities.activity_v1`. A silent turn stays Working in lists for up to 15 minutes
(`quiet_turn` in `interface-api.md`). With peer messaging enabled and the Operator Portal
disabled, the peer mailbox and orderly session finish remain available. A
prompt or Stop ring reads pending message IDs. The message stays queued until a
receiver claims it. Durable acceptance and an explicit task result have
separate protocol steps.

A connection-owned receiver attaches its own `receiver` state stream for the
registered generation before reporting ready. The separate session stream
authenticates the launch. Losing the receiver stream ends its readiness and
triggers registration for a new generation. A server that does not offer the
receiver state stream (`control_state_protocol` 1) is refused; there is no
heartbeat-lease fallback. Kimi advertises a waiting native turn with no idle
delivery capacity. Queued messages stay in the mailbox until the model listens,
even across receiver state updates.

### Account switching

On by default. Nothing below runs once the fleet setting
`account_live_switch_kimi` is stored as `0` (`POST /admin/accounts/live-switch/kimi`,
`{live_switch: false}`); an unset key reads as on. The two-account live check below
is the way to verify it.

- **Scope.** Every `ckx` launch is its own account scope: the binding, session
  marker and repair flag live in the launch's private `KIMI_CODE_HOME`
  (`<private home>/auth.json` is the pool's state file, never a credential).
  A switch therefore moves exactly one launch; a sibling launch on the same
  host keeps its account. In-session helpers (`ckx accounts …`, the MCP account
  tools) see that private home as `KIMI_CODE_HOME` and act on the launch.
- **Advertised mode.** An interactive TUI launch (no `--prompt`, no
  `execute`, no utility subcommand) with a portal session can restart; every
  other launch, and one whose portal registration did not come up (no hooks,
  no native session id), runs no supervisor and keeps its launch-time
  account. The lease states `switch_modes: ["restart"]` only once the
  supervisor runs: the first acquire carries no modes, and
  `accountpool.StartArmedSupervisor` repeats the acquire with the same
  session id and account and the modes. Server side that keeps the lease
  row (account, binding generation, pause state, ownership) and overwrites
  `switch_modes` (absent clears it), but it is a full acquire: it bumps the
  account's `last_selected_at`, ensures a fresh projection and releases the
  lease when that refresh fails (the heartbeat then re-reserves it). A
  failed statement is repeated by the next heartbeat. A restart is visible,
  so the wrapper acts on urgent directives only (quota exhausted, account
  paused or unverified, operator or agent request); the server does not send
  balancing moves to a restart-only scope either.
- **Refused commits.** A commit refused with 409
  `account_switch_target_unavailable` (also when the target's login is not
  proven right now: the server withdraws the request and says
  `withdrawn: target_unproven`), `account_switch_target_unproven` (the code
  of an explicit switch request refused for the same reason),
  `account_switch_stale`, `account_switch_unsupported_engine`, or with 401,
  drops the directive: the launch keeps its account and does not retry; an
  unchanged repeat of the same request (same `requested_at`) is not armed
  again for five minutes; a request issued again arms at once.
- **Why restart.** kimi-code re-reads `credentials/kimi-code.json` on every
  request, but `X-Msh-Device-Id`, the region (`oauth_host`) and `base_url` are
  fixed at process start, and every Kimi login has its own device id (minted
  by its seeding login). After the commit the wrapper compares the new
  projection with the running process: same device id, OAuth host and base
  URL → the file is rewritten in place (no restart); anything else → restart.
  No server-side target rule is needed (`SWITCH_TARGET_RULES` has no Kimi
  entry): any usable account is a target, and the pairing only decides live
  versus restart on the host.
- **Sequence.** At an idle point (the hooks reported the end of the root turn
  at least 3 s ago; no hook evidence counts as busy) the supervisor pauses the
  readiness loop and the communicator auth watch, commits
  (`POST /auth/sessions/switch` with `switch_mode: "restart"`), stops
  kimi-code (SIGTERM, then kill after the grace period) before the new
  projection reaches the file, writes it under a CAS on the access-token
  digest, re-pins the runtime to the new account, restarts the sync on the new
  binding, re-renders `config.toml` (region, hooks) and starts kimi-code again
  with the original options minus `--session`/`--continue`/`--prompt` and
  positional prompt words, plus `-S <session_UUID>`. When the switch does not
  finish within two minutes kimi-code is started again on the credentials in
  place, and a later write stops it again first. The restart refuses to
  run while the native session id is unknown. The server renews the target
  before it moves the binding; a renewal that fails, or a target
  whose login is not proven, answers 409 `account_switch_target_unavailable`
  with the request withdrawn, which the supervisor drops before it stops
  kimi-code (interface-api.md → *Account switch safety*).
  A resume never starts a fresh session.
- **One account on disk.** A projection is `device_id`,
  `credentials/kimi-code.json`, the regional `credentials/kimi-code-env-*.json`
  of a `.ai` login, and the provider block of `config.toml`. The wrapper
  writes the files one by one (each an fsynced atomic rename, the credential
  kimi-code reads written last) after a snapshot of each; when one write
  fails, every file already replaced is put back and read back, and the
  runtime's memory (account, device id, region) moves only after the whole
  set is on disk. Whether the rollback worked is decided by reading every
  file back (a write that failed before its rename changed nothing); one
  that cannot be verified marks the private home incoherent, and only then
  does `RestoreProjection` retry that same snapshot set (a file kimi-code
  changed itself is never overwritten). Switch writes run only while
  kimi-code is held down (`WhileStopped`); the restart leaves the hold under
  the same lock before it prepares, and `Resume` does nothing while
  kimi-code runs, so no write overlaps a preparation or start. Before every
  restart `prepare` restores an unverified rollback, renders `config.toml`
  and verifies the provider block against the credentials' endpoint;
  kimi-code starts (also after the two-minute timeout) only on a verified
  set. A failed write resumes kimi-code only on the old set; when that
  cannot be verified it stays stopped and the next attempt restores first.
  A regional file of an account left for `.com` stays in the private home;
  `config.toml` no longer names it.
- **Done only with a successor.** After a restart write the switch is not
  done, announced or its repair flag cleared until a kimi-code started since
  has reported the launch's exact native session (its `SessionStart` hook);
  the adapter implements `accountpool.SuccessorGate`, starts the stopped
  kimi-code itself and waits up to 45 s per attempt. A `prepare` that fails
  keeps kimi-code down and the launch alive: each supervisor attempt or a
  15 s timer retries it, ten times at most, then the launch ends with the error.
- **Notice.** Kimi cannot inject a prompt while idle. The wrapper prints
  `ckx: resuming Kimi session … after the account switch` and leaves a switch
  notice that the next `UserPromptSubmit` hook adds to the context. The
  server's ACCOUNT/1 notice says the backend restarted, or that the wrapper
  "switched in place" when the previous and the target login share device id,
  OAuth host and base URL (`kimiSwitchInPlace`, the server side of
  `LiveCompatible`; decided at commit, before the write).
- **Adoption report.** Neither the write nor the request to restart is
  adoption. The wrapper reports it with
  `POST /auth/sessions/adopted {engine: "kimi", session_id, account_id,
  binding_generation, evidence}` once the hooks show the first root turn
  that started after the switch: in the kimi-code resumed with `-S` on the
  new account's projection, device id and endpoint (`resume`), or, after an
  in-place write, in the same process, which rereads the credentials for
  every request (`reload`). A resume that fails never reports. Kimi's hooks
  give no ready signal of their own (a resume `SessionStart` of an idle
  session changes no turn state), so the report waits for the next prompt; a
  server that lets a continuation wait for it must bound that wait.
  It is sent once per binding, only while the scope is still bound to it; a
  server without the route (404 `Route not found`, or 405) is not asked
  again by the launch.
- **Lost commit answer.** A heartbeat that adopts the new binding marks a
  repair; the supervisor fetches the bound account's projection
  (`/auth` retrieve without the runtime's account pin) and performs the same
  write. The readiness loop never rewrites a running process onto another
  account: a projection for an account other than the one the runtime holds
  is refused without ending the session.
- **A failed report is kept.** When the report of a quota refusal hits a
  short server outage (a 503, a restart), it is not lost: the launch's broker
  keeps it as one observation (`X-Cxx-Watchdog-Observation`, stored 0600 under
  `~/.cxx/receipts/<server>/watchdog-observations/`) and sends it again until
  the server acknowledges it; at exit Finish carries the newest unacknowledged
  one. The replay is stamped with the binding the turn ran on
  (`observation_id`, `account_id`, `binding_generation`, server flag
  `failure_account_v1`). Details: `docs/interface-clx.md` → *Failure reports
  survive a failed upload*.
- **Quota producer.** The `StopFailure` hook runs `agent watchdog-event`. The
  Kimi dialect reads `error_type`/`error_message` (hook payload
  `errorType: error.name`, converted to snake_case).
  `APIProviderQuotaExhaustedError` (HTTP 429 with code or type
  `exceeded_current_quota_error`) reports `failure: capacity` plus
  `quota_limit: true`, so the server marks the account exhausted and requests
  an urgent move; `APIProviderRateLimitError` and
  `APIProviderOverloadedError` report capacity only and never mark the
  account. Subagent failures (any `agent_id` but `main`) and other classes are
  not reported; that includes a rejected login: no Kimi error class for it has been captured, so
  ckx sends no `failure: auth` (Claude and Codex do). The capacity report also
  feeds the existing per-engine quota recovery of the session watchdog
  (`watchdog/activity`), whatever the switching setting says; the exhaustion
  marker is written whatever the setting says too, so the next launch avoids
  the refused account. A live Kimi session gets no automatic continuation
  (`kimi-hooks-v1` has no idle delivery): its stop stays manual and one admin
  event `quota.stop.manual` says so.
- **Quota stop.** The refusal records a stop in `agent_quota_stops` with proof
  `quota_limit` like Claude's and Codex's, also while the setting is off: the window and reset come from the stated `retry_not_before`, else
  from the readings; a bare default guess is not shown as the reset (NULL).
  An unlimited or disabled account records none. An ended
  session on a resident-daemon host resumes from its transcript (`resume`); a
  live Kimi session shows `ckx resume <session>` (`manual`,
  `live_session_engine`), because kimi-code has no idle push that could carry
  a continuation.
- **Removed account.** A heartbeat whose account was removed after the lease
  was renewed answers 200 with `refresh_state: "account_removed"` and no
  credential fields instead of failing in the refresher; other refresher
  errors keep failing the heartbeat.
- **Scoring.** The 5 h window (`limit_5h`) is the short window and the weekly
  window (`limit_7d`) the long one; the monthly windows are observation only.
  A stored Kimi usage reading wakes the account-policy worker.
- **Agent sessions.** Migration 0161 records the provider lease an agent
  session was bound with (`agent_sessions.provider_session_id`), so a switch
  moves only the switching launch's agent session even while a sibling launch
  on the same host still runs on the old account.
- **`/me` shape.** Taken from kimi-code, not the live API:
  `packages/oauth/src/managed-userinfo.ts` `parseManagedUserInfoPayload`
  requires a top-level non-empty string `user_id` and reads an optional
  `email`. The server parser accepts that plus integer ids and a
  `data`/`user` envelope; a payload without an id is `unavailable`, so a
  login during an outage or after a shape change keeps getting 503
  `account_identity_unavailable` instead of being filed under a guess.

Post-deploy live check (needs two real Kimi Code subscriptions, A and B, each
seeded with its own `ckx login`; never this machine's own login):

1. `ckx accounts list` shows A and B with distinct labels from `/me`. If the
   API log shows `kimi identity: /me response lacks user_id`, the live shape
   differs: capture the field names (not values) and adapt `parseUser`.
2. Make sure `account_live_switch_kimi` is not turned off (default on). Start `ckx` interactively, send one
   prompt, wait for the answer.
3. Ask for the switch from inside the session (the model runs `ckx accounts use <B>`
   through its shell tool, or calls the `account_switch` MCP tool), or use the Accounts
   page "Switch". A `ckx accounts use` from another terminal has no live scope there and
   only records a preference for the next launch.
   Expect within about a minute: `ckx: native Kimi stopped: switching the Kimi
   account; resuming this session`, then `ckx: resuming Kimi session
   session_… after the account switch`; the TUI shows the same conversation.
   Check that the terminal is usable afterwards (cursor, echo, colours).
4. Send a prompt: the answer arrives and the context carries the switch
   notice; `ckx accounts list` shows the launch on B; the Accounts page shows
   the scope on B and `provider_account.switched` in the audit log. The
   agent's ACCOUNT/1 notice says "restarted" for two subscriptions with their
   own device logins (the normal case) and "switched in place" only for two
   logins that share a device id.
5. Quota producer: on an account whose quota is spent (or with the server
   answering a stub 429 `exceeded_current_quota_error` through a test
   `base_url`), the failed turn records `provider_account.quota_exhausted`
   and the launch moves to the other account. With the setting off the same
   turn shows an open stop with proof `quota_limit` on the Watchdogs page.
6. Turn the setting off again if any step fails.

### Business workspaces

`/workspace` switches between a personal and a business workspace through a
token grant (`urn:kimi:params:oauth:grant-type:workspace_switch`, form
`business_id`) that needs the refresh token. Managed sessions hold an
access-only projection, so `/workspace` fails there with "has no refresh_token;
re-login required". That is the intended result of the server being the only
refresher; a workspace change needs a new enrolment of that login. `/me` also
returns `workspace_name`, but the fleet identity stays `<oauth_host>:<user_id>`
(`kimi-identity.ts`): a personal and a business login of the same user count as
one identity. Whether quota and `/usages` are scoped per workspace is unknown
without a business account.

A refresh answer carrying `REASON_BUSINESS_MEMBER_REMOVED` or
`REASON_BUSINESS_MEMBER_DISABLED` means "log in again" to the CLI
(`packages/oauth/src/business-membership.ts`), which treats every 401/403
refresh failure as unauthorized. The server refresher (`refresh-owner.ts`) maps
only `error = invalid_grant | invalid_client` to `login_required`; any other
refused refresh becomes `uncertain` (`provider_outcome_unknown`). No
revoked-member refresh answer has been captured, so a captured payload is needed
before such an account can move to `login_required` instead of `uncertain`.

### Gateway (`/kimi/v1`)

The OpenAI-shaped surface (`/models`, `/chat/completions`, `/responses`) uses
Kimi-scoped `sk-ckx-` keys and the surface/backend routing contract. It starts
disabled (`kimi_api_disabled=1`) pending operator opt-in because subscription
gateway terms are unclear. It never silently selects Grok/Claude/Codex when
Kimi was selected. With the surface source `upstream` (or a key pinned to it) the surface forwards
every request 1:1 to `https://api.moonshot.ai/v1` with Moonshot API keys stored on the server
(provider `moonshot` in `/admin/provider-keys`, a per-key base URL for other Moonshot regions); the
subscription projection and runner are not involved. A stored Moonshot key never enables the surface
by itself: `kimi_api_disabled` and the Kimi engine master switch still gate it. See
`docs/interface-api.md` → *Upstream source (provider API keys)*. The emulated source leases one Kimi
account per request from the pool under the launch rules and passes that account's access-only
projection (expiry as epoch seconds) to the runner; an account whose login must be renewed is skipped
(`server-account-lease.ts`). The runner writes a dedicated inference-only agent file
with `tools: []` and the supplied system text, then starts `-p` with
`--agent-file`; gateway calls do not resume an existing session. Native
stream-json provides no usage or stop reason: adapters preserve unknown usage
and reject controls requiring exact telemetry instead of inventing values.

### Admin API and console shapes

- `/admin/kimi/*` mirrors `/admin/grok/*` (keys, settings, models, config and
  the version lock `POST /admin/kimi/version`) with `kimi` substituted; `/admin/hosts/:id/kimi-version`
  mirrors the Grok route.
- Account usage for `engine = "kimi"` (Accounts, Overview, `/quota`):
  `{"plan_name": string|null, "windows": [{"kind": "five_hour"|"weekly"|"month_total"|"month_code", "used_percent": number, "resets_at": string|null}], "fetched_at": string|null, "checked_at": string, "error_code": string|null}`.
  `five_hour` maps to the short quota window and `weekly` to the long one.
  Fresh 5-hour and weekly terminal quota bars mark elapsed time and color usage
  beyond that share amber. Monthly windows show usage and the reset countdown.
  An answer carrying `quota_pool` (more than one account) also lists every
  account under the bar. The list uses the clx/cdx rows (see
  `docs/interface-clx.md` → *Pools on the card, `status`, `doctor` and the
  statusline*). The bound account is the leased one, even when the `/auth`
  answer predates the lease. Grok and Kimi keep any emulated-budget "pause"
  suggestion, because their run stays on its account. A server that computes
  quota pace adds a dim `Pace: <line>` under the account rows and
  `pace | verdict=… | <line>` in the minimal form (see `docs/interface-clx.md` →
  *Quota pace*). Kimi pace always uses the window average (no stored history),
  so its confidence is low.

## Intentional deltas

- No idle push: a message to an idle interactive Kimi session waits until the
  next prompt or turn end (shown as delivery timing `after_turn`).
  The console still reads such a session as Ready (its receiver heartbeats while
  idle); the wording "Ready · reads at the next prompt" is recorded in
  `docs/engine-parity.md` and waits for a check against a live Kimi session.
- No OS sandbox exists in Kimi; posture projects only `default_permission_mode`
  and `[[permission.rules]]`.
- Gateway surface disabled by default (see Identity); no native stream-json usage or stop reason.
- The server is the single refresher; local canonical auth reconciliation is explicitly refused.
- Device login, refresh and `/usages` are built from the kimi-code source and
  covered by mocks; no live Kimi Code subscription has verified them.
- Console sign-in (Accounts → "Sign in here") is not available for Kimi yet
  (`available: false`, `reason: "not_available_yet"`): no attended console
  login has been observed, and Kimi has no provider identity, so a renewal could
  not detect a wrong account. Upload and the one-time command remain the paths.
- Plan brief after compaction arrives at the next prompt or tool call (no idle
  push); see *Plan brief re-injection* and `docs/engine-parity.md`.

## Plan brief re-injection

The server renders one `PLAN/1` brief (card #2, `api/src/services/plans/reinject.ts`);
this wrapper only delivers it. A session that announces `plan_notice_version: 1`
(`wrappers/cxx/internal/agentportal/capabilities.json`) receives `plan_brief_digest`
in its `agent-messaging/self` response and `plan_brief` plus the digest in its
`agent-messaging/mailbox` response, only while `plans_enabled` is on and its address
holds an open plan role. cxx stores the text per session in
`~/.cache/codex-orchestrator/plan-notices/<session>/` (`internal/plannotice`) and
appends it once per digest to the next `cxx-agent` tool result; `agent_self`, which
already shows `plan.brief`, acknowledges it instead. The digest leaves out the
brief's `Last:` journal line, so progress lines do not re-inject it. Server-built
continuations and the `ACCOUNT/1` notice carry the brief as well, independent of
the wrapper. `cxx doctor` names the delivery class in its `Plans` row.

Kimi: `SessionStart` (`cxx agent native-session`) asks the broker for the brief.
With a `source` other than `startup` (compaction, resume) it is recorded with a new
context epoch; a `startup` records it once per plan. It reaches the model at the
next `UserPromptSubmit` on the hook's plain stdout, or the next `cxx-agent` tool
result: there is no idle push. The hook prints nothing at `SessionStart`, because
whether that stdout enters Kimi's context has not been verified on a live session.

## CLI surface

| Command | Behavior |
|---|---|
| `run` (default) | Sync and launch Kimi with its leased access-only private runtime after the shared [startup update recovery](interface-cdx.md#startup-update-recovery) check. See [wrapper error messages](interface-cdx.md#wrapper-error-messages) for recovery guidance. |
| `resume` | Resume the native `session_<UUID>` with `-S`. |
| `sync` / `auth-sync` | Sync signed config, instructions and native Skills. |
| `status` | Report installation, API and auth readiness. |
| `doctor` | Diagnose config, binary, runtime and auth readiness. |
| `update` | Update shared cxx and the pinned verified Kimi binary, then sync. Every self-update also reports its phases (`started`, `downloaded`, `verified`, `swapped`, or `failed` with a reason) to `POST /host/cxx-update/report`, best effort: a report that cannot be delivered never delays or fails the update, and builds before this change send none (the console shows its Update steps only for hosts that report). |
| `cron` | Shared host maintenance schedule. |
| `uninstall` | Remove managed Kimi content (skills, owned config keys, the memory reminder, an unedited `AGENTS.md`; [what stays](USAGE.md#uninstall--decommission-a-host)) and the installation with session fencing. A missing private installation counts as removed. An active private executable, held installer lock, redirected store path or filesystem error is reported. |
| `login` | Dedicated throwaway device login and canonical server seed. |
| `login retry` / `logout` | Retry an unaccepted sign-in within 24 hours, or erase the pending sign-in. |
| `accounts [list\|add\|use]` | Kimi account pool: `list [--json]`, `add` (isolated device login with a fresh device id, enrolled with `enroll: true`), `use <id\|auto>` (next launch). See `docs/interface-cdx.md` → *Account pool commands*. |
| `auth-upload-auto` | Accepted no-op; hosts own no canonical refresh token. |
| `auth-reconcile` | Explicitly refused: the server owns canonical refresh. |
| `secret store SLUG --file PATH` / `--stdin` | Shared cxx command: save a fleet credential through MCP `secret_store` without the value entering model context (`docs/interface-cdx.md` → *Local secret store from a file or stdin*). |
| `secret exec --env NAME=SLUG -- COMMAND` | Shared cxx command: replace the wrapper with `COMMAND`, with fleet secrets read through MCP `secret_get` into its environment only (`docs/interface-cdx.md` → *Local command with fleet secrets in its environment*). |
| `help` | Wrapper help without launching or authenticating. |

### Emergency mode

`ckx emergency [--] [native arguments]` and
`cxx emergency kimi [--] [native arguments]` run the native Kimi CLI directly.
They use the same signed secure-host check (`docs/interface-cdx.md` →
*Emergency mode*) and require a native login in `$KIMI_CODE_HOME` (default
`~/.kimi-code`). Binary lookup checks `CKX_KIMI_BIN`, the read-only
`~/.ckx/state/kimi-bin` cache, and the native `kimi` on `PATH`.

## Launch picker

The web console's launch-picker setting (fleet default, per-host override;
`ckx launch-picker` prints it), `--pick` and `--no-pick` open the Kimi model
cross (model clouds in the nebula) before an interactive `ckx` launch; contract and bypass rules in
`docs/interface-cdx.md` ("Launch picker"). The choice starts as `ckx run -m M`
(Kimi's effort travels as `CKX_LAUNCH_EFFORT`, as for the launchpad), so the boot
card stays. `launch-picker` is a shared cxx command and not a row of the table above.

## Engine coverage check

`api/test/unit/contract/engine-parity.test.ts` reads the TypeScript sources of the API and the
console and fails when an engine-keyed map, list or union in the API, or an engine-keyed map in the
console, names some engines but not all of them. A deliberate subset is declared in the test's
`PARTIAL` table with its reason; an entry that no longer matches the code fails too. The wrappers are
not covered by it.

## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.

## Native configuration maintenance

The runner image pins Kimi Code 2.11.0. The native settings were last reviewed against Kimi Code 2.11.0 (2026-12-23).
The Engines editor validates user `config.toml` defaults against the
source-tagged [Kimi Code configuration sections](https://github.com/MoonshotAI/kimi-code/tree/5ee2c92e37516b7cb4dbc3315d1e6de9959caee2/packages/agent-core-v2/src). Fixed root and nested keys reject unknown settings,
wrong types and ignored retirements. Map names (provider/model aliases,
headers, environment variables, secondary-model aliases) remain literal,
including dots; validation executes no hook, helper, provider request, remote
launcher or optional service. It preserves explicit false/zero values and does
not insert native defaults. Integer fields also require lossless JavaScript
integers (at most 9,007,199,254,740,991), matching the native TOML parser;
unsafe stored numbers remain visible for correction.

The inventory covers default model/provider, permission/plan defaults, skill and
agent paths, telemetry/session-title/survey flags, providers/models and model
overrides, model catalog refresh, thinking, loop control, token counting,
task/background, subagent pool, subagent/swarm timeouts, MCP timeouts and message
size, Skill on/off rules, cloud instructions, request overrides
(`model_overrides`), approval review (`auto_review`), identity, tool selection,
read/image limits, database base/watch, workspace trust requirement,
experimental flags, the two built-in service configurations, permission rules,
remote declarations and lifecycle hooks. Separate native `tui.toml`, projects
registry/trust records, private authentication and remote-runtime provisioning
are not distributed by this editor. Authoring a declaration/reference does not
install or activate its remote environment or credential.

| Values | Validation |
| --- | --- |
| `default_plan_mode`, `thinking.enabled`, catalog `refresh_on_start` and other switches | Actual booleans; strings are rejected |
| `loop_control.max_steps_per_turn`, `max_attempts_per_step`, `reserved_context_size` | Nonnegative integers; zero is retained |
| `max_ralph_iterations`, `compaction_trigger_ratio`, `compaction_max_attempts` | Integer ≥ −1; number 0.5–0.99; integer ≥ 1 respectively |
| `task` / legacy `background` | Nonnegative integer timeouts/grace periods; positive `print_wait_ceiling_s` / `print_max_turns`; `print_background_mode = exit|drain|steer` |
| Subagent/swarm timeouts | Nonnegative integer milliseconds, including zero |
| MCP timeout/reconnect fields | Integer milliseconds 1–2,147,483,647; `startup_wait_ms` 0–2,147,483,647 |
| `[mcp] max_stdio_message_bytes` | Integer 1–536,870,888 (native default 32 MiB) |
| `[[skills.config]]` | `enabled` boolean and exactly one of `name` / `path`, both nonempty |
| `cloud_instructions` | Boolean |
| `[model_overrides]` | `temperature` / `top_p` numbers, `thinking_keep` text, `max_completion_tokens` integer (0 or less removes the cap), `stream` boolean. The native client does not validate this table, so only the editor catches a wrong type |
| `[auto_review]` | Nonempty `model` / `effort`, `timeout_ms` 1,000–120,000 |
| `experimental` | Flat flags are booleans; `cli` / `desktop` are only flag tables of booleans |
| Model context/input/output and read/image limits | Positive integers, including model `overrides`; identity/routing fields are rejected in model overrides |
| Permission rules | `allow|deny|ask`, nonempty native pattern, persistent `user|project` scope; transient turn/session scopes are ignored by the user consumer and rejected here |
| `secondary_model` | `models` values are a hint text or `{ description, effort }`; `follow_main` is a boolean, `providers` nonempty provider ids, `rule` text; `default_model` must name a `models` entry when both are set |
| Hooks | Native event enum, nonempty command, optional string matcher, integer timeout 1–600 seconds; unsupported hook fields rejected |
| Services | Only `moonshot_search` / `moonshot_fetch`; unsupported service names cannot be silently ignored |

Version gates. `default_provider` and `model_catalog` (including
`refresh_on_start = false`) need no gate: the **2.5.3** floor already has them.
Delivery of a setting a host's client cannot read fails with the required
version and the `ckx update` instruction; admin authoring and preview stay
independent of installed hosts. `kimiNativeMinimum` returns:

- **2.6.2** for provider `search_url` / `feedback_url` and a literal
  `secondary_model.models.primary` pool entry (2.5.3 lacks those provider fields
  and reserves the pool name `primary`). Provider/header names that merely
  contain those strings do not trigger it.
- **2.7.0** for a provider with `type = "bedrock"`, also when a `search_url` is
  present. The gate matches the exact type string on any provider entry; a
  provider or model that is merely named `bedrock` or has an empty or other
  `type` does not trigger it. AWS credentials come from the host's shell
  credential chain, not from this configuration.
- **2.9.0** for any `[experimental]` table value. `[experimental]` is a strict
  object of two flag tables, `cli` and `desktop` (`beta = true` inside one is
  the Beta master switch); flat booleans are still read and copied into both
  tables (`notify_user` into `cli` only). Older clients reject either table. A
  flat boolean named `cli` or `desktop` is rejected with its own reason, both in
  the editor and when a stored setting is rendered for a host; remove it in the
  editor.
- **2.11.0** for a subagent pool only that version reads: `secondary_model.follow_main`,
  `providers` or `rule`, a `models` entry written as `{ description, effort }`, or a
  `models` table without `default_model`. Kimi Code 2.10.0 rejects the whole file
  for an entry table (`doctor config`), ignores the other three keys, and starts
  no session on a table without `default_model`.

**Subagent pool on 2.11.** Kimi Code 2.11 replaced the fixed default with a
choice per start. A pool written for older clients is still rendered unchanged for
every host, but 2.11 reads it differently:

- `default_model` counts only on its own (it is then a pool of one). Beside a
  `models` or `providers` key it is ignored without a message.
- `default_effort` is ignored without a message. Set `effort` per entry; the native
  client checks it against the model when a subagent starts.
- With two or more models (`follow_main` adds the main agent's own as `inherit`) a
  start that names no model fails with "The model parameter is required because
  multiple subagent models are configured". One entry pins every subagent to it.
- The alias `inherit` is reserved. New settings in the 2.11 form refuse it.

The Engines editor shows these points under the JSON while such a pool is in the
draft. The server never rewrites the stored values. `follow_main = true` without
`models` or `providers` has no effect. A fleet with hosts on both sides of 2.11 keeps
`default_model`, `models` with hint texts and no 2.11 key.

`[mcp] startup_wait_ms` (default 2000, env `KIMI_MCP_STARTUP_WAIT_MS`) and
`providers.<name>.display_name` need no gate: older clients accept and ignore
them. The same holds for `[[skills.config]]` and `[mcp] max_stdio_message_bytes`
(both 2.10.1), and `cloud_instructions`, `[auto_review]` and `[model_overrides]`
(documented since 2.11.0): `doctor config` of 2.5.3 and 2.10.0 accepts them, at most
with an "ignored" warning. On an older host the setting has no effect, so a Skill switched
off here stays available there. 2.10.0 already reads `[model_overrides]` except
`stream`. `[mcp] default_deferred` defaults to true.

Notes on the newer settings:

- `[[skills.config]]` is one list. Once the fleet sets it, it replaces the list a
  user keeps on the host. The last matching rule wins; names ignore case and a plugin
  Skill is `plugin:skill`.
- `[auto_review]` only configures the experimental review of `Bash` and MCP calls by
  a model. It does nothing until the operator also sets
  `experimental.cli.auto_review = true`; the fleet never sets that flag. Reviews may
  use the subscription quota.
- `cloud_instructions` is left unset by the fleet, and the native default is **on**: for
  a signed-in Kimi model Moonshot can then supply the main agent's built-in
  instructions from the cloud in place of the bundled ones. Whether the fleet turns
  this off is an operator decision; set `cloud_instructions = false` to do so.

New input rejects `loop_control.max_retries_per_step` and
`max_steps_per_run` with their `max_attempts_per_step` / `max_steps_per_turn`
replacements. Stored reads and idempotent migration **0134** rename only valid
nonnegative integer values; an explicitly present successor always wins.
Invalid old values and unknown siblings remain available for correction.
The same migration removes exact obsolete `secondary_model.force` and removed
secondary tuning fields (`max_context_size`, `max_input_size`, `max_output_size`,
`capabilities`, `display_name`, `reasoning_key`, `adaptive_thinking`,
`support_efforts`, `off_effort`). Configure tuning on the referenced model entry;
`default_effort`, `default_model` and pool entries survive. It also removes
`task.max_running_tasks` / `background.max_running_tasks`, which have no
replacement. Other engines, literal map names, sibling settings and stored TOML
body/hash snapshots are preserved. New input cannot reintroduce removed keys.

Kimi 2.10 removed global full-text search: new input refuses
`database.global_search`, `database.search`, `database.search_sync_session_cap`
and `database.search_sync_debounce_ms` (the CLI ignores them with a warning);
`database.base` stays valid. The refusal is not gated on the host version, so
hosts below 2.10 cannot be given these keys either. A stored value is removed on
read, like the other retirements above: the editor no longer shows it, the next
save (including a model or effort change through `POST /admin/model-defaults/kimi`
or `/host/model-defaults`) drops it from the stored document, and it is never
written to the rendered `config.toml`. An emptied `[database]` table goes with it.

Kimi 2.11 removed the `wait_for` flag and the WaitFor tool (`TaskOutput` waits now).
New input refuses `experimental.wait_for`, also inside `cli` and `desktop`. A
stored flag is removed on read in the same way, together with a table it leaves
empty; hosts on 2.9 and 2.10 therefore lose the tool as well.

Refused with their own reason:

- `provider_registries` and `providers.<id>.registry` (2.11). The native import
  (`kimi provider add`) writes them and, on each refresh, rewrites the providers,
  the models and the `exclude` list of the registry. A central copy would undo that on
  every sync, and older clients find no credential on such a provider. Import on the
  host (the sync keeps entries the fleet does not own) or declare the providers and
  models here. `providers.<id>.source` of the older import stays accepted; 2.11
  converts one with `kind = "apiJson"` into a registry at startup.
- `update_channel`. The fleet decides the version and hosts follow with `ckx update`;
  managed starts switch the native updater off.

Internal environment-bound `cron` controls and `thinking.forced_effort` are not
persistent user settings; the latter uses `KIMI_MODEL_THINKING_EFFORT`, while
`thinking.effort` remains the user default. The `[hosts."<name>"]` section
(`host`, `name`, `enabled`, `identity_file`, `remote_bin`) is refused with
its own reason: it is consumed only by Kimi's web/desktop server SSH-host
bridge, which is outside the managed `ckx` lifecycle. Other unknown keys keep the
generic "unsupported user setting" error. A `permission` or `[environments]`
section that fails native validation falls back to defaults or the
last-known-good value with diagnostics only, so central validation remains the
gate.

**Changed native behavior in 2.11** that a stored configuration meets without any
edit (checked against the 2.11.0 source):

- An explicit `allow` rule now runs a dangerous command without a prompt. Up to 2.10
  the dangerous-command guard came first in interactive sessions. Review broad rules
  such as `Bash(*)`; `deny` still wins, and `ask` outranks `allow`
  except in `auto` mode, which approves by itself as before.
- Background `Bash` tasks have no default timeout any more (10 minutes before). Set
  `task.bash_task_timeout_s` to bring one back.
- `image.read_byte_budget` defaults to 500 KB (256 KB before) and now caps every image
  sent inline. Images uploaded as files do not count.

Generated configs keep the fleet privacy defaults (`telemetry = false`,
`auto_session_title = false`, `disable_feedback_survey = true`). Native
`doctor config` warns that the last two top-level keys are ignored by its
v2-core inventory; that warning is a diagnostic scope limitation, not a
retirement. The client maps them (`packages/node-sdk/src/v2/config-mapper.ts`
projects `autoSessionTitle` and `disableFeedbackSurvey`), and the TUI's session
title and the feedback survey read them. Removing the flags could re-enable
title/survey behavior. Native oracle tests allow precisely those two known
warnings and reject unexpected ignored top-level fields. Doctor also accepts
ignored obsolete fields, so doctor success alone does not prove consumer
support: the source inventory establishes removals and version gates.

Open points:

- Managed OAuth catalog refresh (`packages/oauth/src/model-alias-merge.ts`)
  replaces remote-owned model fields (`maxContextSize`, `capabilities`,
  `displayName`, `supportEfforts`, `defaultEffort`); only `[models.X.overrides]`
  survives. The fleet renders those at the top level of the model table
  (`kimiSettingsDocument` in `client-config.ts`), so a refresh can replace them
  until the next sync. Each sync that carries a managed config body or owned
  paths runs `SyncConfig` (`app/kimi/main.go`, `internal/kimi/config.go`),
  which merges the managed partial into `config.toml` again. Not verified
  empirically (needs OAuth): whether the refresh rewrites the same
  `config.toml`, and whether `[models.X.overrides]` is honoured at the 2.5.3
  floor.
- Whether rendered capabilities should declare `dynamically_loaded_tools`,
  which needs the live catalog's `tools.dynamic_load` per model.
- The default-effort and `kimi-for-coding` context decision under
  *K3 and K3 256K retired*.

### Organization-managed policy

Kimi reads a fixed OS scope, `/etc/kimi/code/` on Linux and
`/Library/Application Support/Kimi/Code/` on macOS, that neither env nor user
config can redirect (`managedPolicyService.ts`). It applies only root-owned
files that are not group- or other-writable. Its `config.toml` and
`config.d/*.toml` outrank the user `config.toml` and env; `AGENTS.md`,
`rules/*.md`, `mcp.json` and `plugins/` add managed instructions, servers and
plugins. `policy.toml` can restrict the fleet: `hooks.allow_managed_only = true`
ignores every user hook, so the receiver (`kimi-hooks-v1`), session binding and
activity reports stop; `hooks.disabled` turns off single events;
`mcp.allow_managed_only = true` drops the user `mcp.json` servers, including the
fleet MCP (`ckx`) and `cxx-agent`, and `mcp.allowed_servers` / `denied_servers`
(exact names or `*` patterns) can exclude either. It can also limit models,
permission modes, tools and plugins. The fleet does not author this scope: it
is OS-admin owned and would need its own policy deployment contract.
`ckx doctor` shows an "Org policy" row when the directory exists and warns,
without writing anything, when `policy.toml` disables a fleet hook event or
excludes `ckx` or `cxx-agent`.

## Session housekeeping

Kimi sessions live in the durable base home, `~/.kimi-code` or the user's own
`KIMI_CODE_HOME` (the private per-launch home links `sessions/` and `cache/`
into it). Housekeeping works there, never in a private home.

`ckx housekeeping status`, `ckx housekeeping run --dry-run`, and `ckx housekeeping run` inspect or remove local native sessions using the centrally signed/current effective policy. `--json` returns structured results; `--engine kimi` selects Kimi when using `cxx`. `ckx housekeeping pin ID` and `unpin ID` manage local protection; ID is `session_<UUID>` or the UUID alone. Automatic upkeep uses the existing cxx coordinator, at most daily after success; an engine in use retries on later maintenance ticks.

Default: enabled, 30 days inactivity, 5 GiB session files per engine/local user, with budget removal only after 7 days. The same protection rules as the other engines apply: native pins, incomplete metadata, fleet resume/wake/recovery bindings and the last session of a fleet address that can still be resumed are kept (`docs/interface-clx.md` → *Session housekeeping*).

A session is a directory `sessions/<project>/session_<UUID>/`, named like the session id Kimi Code gives it (`session_<UUID>`, the form the server stores and `-S` resumes; pins, fleet bindings and `session_index.jsonl` use the same spelling). Sessions migrated from kimi-cli or imported from another engine are named `ses_…`; housekeeping leaves them alone and does not count them. Its `state.json` (or `session-meta/state.json`) must be version 2 and name the same id; `custom.parent_session_id` links a subagent session to its parent, which then share newest activity and protection, and `custom.pinned` is the native pin. A missing state file protects the session (`incomplete_native_metadata`); an unknown version, a mismatched id or an invalid parent stops the run (`unsupported Kimi session state`). Removal also drops the session's lines from `session_index.jsonl` (`sessionId`) and deletes the derived indexes `sessions/.index-cache`, `cache/query-store` (Kimi up to 2.9) and `database/session-index-v5.sqlite` with its `-wal` and `-shm` files (Kimi 2.10), which Kimi rebuilds from `state.json` at its next start; other files in `database/` are left alone. Provider auth, config, `AGENTS.md`, skills and worktrees are not touched.

Like Codex and Grok, and unlike Claude, Kimi is cleaned only while it is idle. A managed launch takes the shared `.cxx-housekeeping.lock` while it prepares and then holds the native lifetime lease `.ckx-sessions.lock` in the base home for its whole life (`kimi/runtime.go`); a run needs both exclusively and otherwise reports `active_launch_or_maintenance` or `active_native_runtime` with the holder (`held by pid N <cmd>`). A running `kimi` process of the same user also defers deletion (`native_process_active`), found in `/proc` on Linux and with `ps` on macOS and BSD. A dry run only reads and reports `native_process_active; deletion deferred`.

Removal uses the journal, quarantine, server reservation and recovery of the other engines (`docs/interface-cgx.md` → *Session housekeeping*); run `ckx housekeeping run` to finish an interrupted cleanup. Output and `--json` name what keeps the space (`held`: reason, sessions, bytes), and `.cxx-housekeeping/skips.json` reports a run that has not completed for 7 days. The orphan reaper (`cxx housekeeping reap`) is Grok-only.

## Explicit task-title and result reconciliation

`agent_session_name(name, replace?)` preserves an existing title by default.
For a new task after `/clear` or a continuation, `replace: true` explicitly
replaces the fleet task title. It does not rename the agent identity or overwrite
an operator's native session name; subsequent native title changes still sync.

`agent_reply` and `agent_task_result` accept an optional `claim_id` containing
the **original accepted delivery claim**. The elected receiver injects it only
from the matching `message_id`; an explicitly conflicting claim is rejected.
When local receipt state is absent, the explicit original claim can reconcile a
result through normal server ownership, binding and lease checks. It neither
accepts new work nor renews or reconstructs a lost lease. `agent_task_result`
retries the same result tuple; explicit terminal replies use a stable
message/claim reconciliation identity. This does not recover the random reply
identity from a different, lost local tracker; reconcile that stored work result
with `agent_task_result`. Lost responses never trigger work replay. For a question
on accepted work, use `agent_send` to the requester with the same `conversation_id`
and `delivery_class: coordination`. An explicit coordination reply requires a result.
When the request is canceled meanwhile, Kimi gets the `WORK-CANCELED/1` notice after the turn. A
reply before that fails with `conversation_canceled:` and says who canceled, when and why, that the
reply was neither stored nor delivered, and which outcome is recorded.

Replacement of an ordinary delivery with a missing transcript requires the signed-in admin action or `agent_fresh_start_approve` with the MCP operator bearer plus a host credential. A peer or wake cannot grant a replacement.

Receiver health distinguishes transport `ready` from `immediate_admission`:
`available` means budget remains (other native and receipt gates still apply),
`budget_exhausted` means the conservative busy-spell slot is spent or awaits a
proven idle boundary, `unsupported` means no negotiated native insertion, and
`after_turn_only` describes Kimi's hook lane. Check `immediate_next_action`.
During active work, `agent_wait(conversation_id)` reads known-conversation
coordination without finishing the accepted task. Otherwise yield at a natural
safe boundary, retaining the original work claim. An MCP tool boundary, listen,
or reconnect does not reset the immediate-delivery budget. Kimi gets no insertion,
neither the first nor [later coordination](agent-messaging-timing.md#later-coordination-of-a-busy-turn)
nor a room message of the fleet owner during the turn. Such mail is an ordinary delivery at
the next prompt, Stop or `agent_listen`, also when its sender asked for `immediate`, and it
carries no `busy_turn_hint`; the receipt of `agent_send` and `agent_reply` counts
coordination still queued for the sender in that conversation
(`waiting_coordination`) and names the `agent_wait` call that reads it.

## Boot card contents

`ckx` follows the unified boot card described in `docs/interface-cdx.md`:
provider account, confirmed session name, model-policy rewrite, host daemon and
communicator state render inside the card instead of as separate startup lines.

A truecolor terminal shows this card in its truecolor skin, described in
`docs/interface-cdx.md` and `docs/terminal-design.md` §4; other terminals keep the plain card. The card is printed once, without motion. Kimi bars carry no forecast ghost because Kimi readings have no projection.

Kimi uses the shared Portal messaging contract. Send `important: true` on `agent_portal_say` or `agent_receiver_reply` for a red inline highlight. The first successful `agent_receiver_reply` finishes the instruction; interim acknowledgements go to `agent_portal_say`. See [Agent chat](agent-chat.md#finishing-an-instruction).
