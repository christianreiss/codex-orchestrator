# ckx — Kimi Code fleet wrapper

From cxx 0.9.183, the shared model selector offers `d` to save the Kimi model and reasoning effort together as its central fleet default without leaving the selector. Models with no effort send explicit `null`; the existing context-window setting is preserved. Any active Kimi-assigned host may save; host overrides retain precedence. See `docs/interface-cdx.md` for save states and offline behavior.

From cxx 0.9.180, `cxx doctor` checks the local PATH commands without loading
signed config, contacting the API or starting background services. Its report
states that scope and points to the installed `cdx`/`clx`/`cgx`/`ckx doctor`
(all four when none is on PATH) for API reachability, TLS trust and sync, which
the engine-neutral check does not cover. Use
`cxx doctor --fix` to repair recognized legacy transition scripts when a stale
`cdx`, `clx`, `cgx` or `ckx` fails with HTTP 401 despite a current `cxx`.
Both historical `INSTALL_MODE=shim` and `INSTALL_CONTEXT=transition` formats
are recognized. Update, cron and startup alias reconciliation publish `cxx`
before migrating scripts, including when the binary is already current.
Repair replaces a recognized script only when its sibling `cxx` targets the
running installation; custom launchers and other installations are preserved.
The full engine doctor includes a Launchers row and suggests the local repair.
Run `cxx codex|claude|grok|kimi doctor` for full engine diagnostics.

Kimi is the fourth engine (`kimi`). The wrapper persona is `ckx` (relative
alias of the one `cxx` binary, like `cdx`, `clx` and `cgx`); the managed native
command is `kimi`. The supported CLI is **Kimi Code CLI** (MoonshotAI
`kimi-code`, TypeScript, shipped as a native binary). The archived Python
`kimi-cli` (PyPI, `~/.kimi`) is not supported and is never installed.

Grok (`docs/interface-cgx.md`) is the structural template: Kimi uses the same
server-owned subscription refresh with access-only host projections, native
on-disk Skills, a private managed home and server-polled usage. The
differences are listed under *Intentional deltas*.

## Contract (verified against merged code 2026-11-12)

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
| Terminal theme colour | amber (`#f59e0b` family); frontend token `--persona-kimi` |

### Native model capabilities (verified 2026-11-17)

The fleet registry owns explicit `kimiCapabilities` and effort metadata; the
renderer transports them into each managed native model entry. Kimi 2.6.2/2.6.3
otherwise resolves missing capabilities as no thinking or media support, so a
configured `max` effort alone can silently become `off`.

Per the [official model table](https://www.kimi.com/code/docs/en/kimi-code/models.html),
both K3.1 Pro models require thinking; the other models allow it to be disabled.
All four offered models accept images and video (the retired `k3-256k` lacked
video input). Coding Highspeed
supports thinking without adjustable effort: its fleet effort list is empty,
its default is null, and obsolete low/high/max settings are removed from rendered
native defaults. The other three retain their existing fleet effort defaults and
all model tiers remain unchanged. These declarations do not verify account or
plan entitlement, nor raise the fleet's configured context limits.

### K3 and K3 256K retired (2026-12-09)

The [official model page](https://www.kimi.com/code/docs/en/kimi-code/models.html),
read 2026-12-09, announces: "K3 and K3 256K (`k3`, `k3-256k`) will be retired
from the Kimi Code Plan on 2026-12-18 at 20:00 (UTC+8)" (12:00Z), and asks users
to switch to K3.1 Pro (`k3.1-pro`) or another available model. Following the
GPT-5.6 Sol/Terra precedent ([model registry](model-registry.md#deprecations-2026-11-28)),
both ids left the registry and are `upgradesFrom` of `k3.1-pro`:

- Pickers, the model-defaults catalog, the signed launch catalog, `/admin/kimi/models`,
  `/kimi/v1/models`, the runner's native model table and the Model Class Check no
  longer list them; the K3 family leaves the tier table.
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
  window wins. K3.1 Pro over K2.8 Preview (`kimi-for-coding`, also 256K) because it is
  the provider's named successor and the same K3 line.
- Stored native settings drop the managed `models."kimi-code/k3"` and
  `models."kimi-code/k3-256k"` entries (the fleet no longer renders their provider
  fields), and `secondary_model` pool references to them move to `kimi-code/k3.1-pro`.
- Tier: healed selections are Tier 3 (K3 was Tier 2). Operator placements stored for
  the retired ids are ignored. There are no Kimi `version_overrides` for models.

**Open operator decision (recorded 2026-11-20, unchanged):** the official model
table and its effort-mapping section name the provider default effort `high` for
K3.1 Pro, K3.1 Pro Highspeed, K3 and K3 256K, and `max` for `kimi-for-coding`
(K2.8 Preview). The fleet registry, which is rendered as native `default_effort`,
keeps the inverse (`max` and `high`). The table also lists up to 1,048,576
context tokens for `kimi-for-coding`, while the fleet caps it at 262,144. Neither
value was changed without an account catalog or an operator ruling. See
[the 2026-11-20 audit](reports/engine-maintenance.md#kimi-code).

New writes through both generic config preview/store and model defaults reject
unsupported efforts with 422. Structured `reasoning_effort` accepts the selected
model's adjustable levels. Native `thinking.effort` accepts those levels plus
`on`/`off`, which are transported unchanged; `thinking.enabled` is preserved.
Pro's native thinking-only rule still prevents disabling thinking. Conflicting
structured/native effort controls are rejected on new writes. The defaults API
replaces an earlier native effort when explicitly editing the structured control.
Without an explicit host effort, host rendering preserves native defaults.

Stored reads heal only known obsolete Highspeed levels and retain historical
structured precedence for old conflicting controls in the projection. Other
invalid effort values remain visible for correction with `validation_error`;
historical body, hash and authored JSON are never rewritten by a read.

Custom aliases and explicit native `models.<alias>.overrides` survive rendering.
Overrides retain native precedence, including capability and effort overrides.
Offline tests execute the pinned upstream catalog/thinking functions against
rendered model records, covering real effort resolution and media flags; source
digests and license are recorded in `api/test/fixtures/kimi-native-2.6/`.

### Database (migration `0130_kimi_engine.sql`, baseline and `schema.ts` in the same commit)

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
  plus `device_id`. Verified against kimi-code 2.5.3 source and binary:
  `expires_at == 0` means the CLI never refreshes on its own and re-reads the
  file on every request; on a 401 it fails with "has no refresh_token;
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
`cache/` and `worktrees/` (linked since the Kimi 2.9.0 review). Kimi 2.9.0 creates the git
worktrees of `kimi -w [name]`, TUI `/worktree` and "Move current" under
`$KIMI_CODE_HOME/worktrees/<repo-key>/<name>` and keeps them after the session
by default. Kimi realpaths that parent before `git worktree add`, so git
records the base-home path. Verified on 2026-12-04 with the official 2.9.0
binary, a loopback provider and a symlinked private home: the checkout and an
uncommitted file survived removal of the private home, and `git worktree list
--porcelain` showed the base-home path, not prunable. cxx 0.9.233 and older kept the
directory inside the private home, so such worktrees and their uncommitted
changes were deleted with it.

Kimi 2.9.0 waits at most `[mcp] startup_wait_ms` (default 2000) for the
initial MCP servers and then fixes a new session's top-level tool list; a
resumed session restores that list. A model without the
`dynamically_loaded_tools` capability cannot call the tools of a server that
connected later for the rest of the session, which would leave a session
without the fleet MCP or `cxx-agent` (`agent_listen`, `agent_task_result`, ...).
The fleet renders explicit model capabilities without that capability. The
wrapper therefore writes `startup_wait_ms = 5000` into the private
`config.toml` of each launch when the merged config has no such key. An
authored value, zero included, is kept, and `KIMI_MCP_STARTUP_WAIT_MS` outranks
both natively. The base-home `config.toml` is not changed. Measured on one
fast host (2026-12-04): `cxx agent mcp --auto` answered `tools/list`
8-15 ms after spawn, the fleet communicator MCP 82-103 ms. A dead user MCP
server now delays a start by at most 5 s, against its 30 s startup timeout in
2.8.1. With the official 2.9.0 binary and a loopback model without that
capability, a stdio MCP server that answers after 3 s was only announced in a
reminder with the default wait, and was a top-level tool with 5000. Native
`doctor config` on 2.5.3, 2.8.1 and 2.9.0 accepts the rendered config; the
older clients ignore the key. Per-server `deferred = false` is not rendered:
it changes how a model with dynamic tool loading discloses a tool that is
already in the baseline (`select_tools`), not whether a late server joins it.
Sessions created before this change keep their restored tool list.

Process environment for every managed start: `KIMI_CODE_HOME=<private home>`,
`KIMI_DISABLE_TELEMETRY=1`, `KIMI_CODE_NO_AUTO_UPDATE=1`.

### Host config (signed `/wrapper/v2/config`)

- Engine enums gain `kimi`; options gain `kimi_model_override` and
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
`https://code.kimi.com/kimi-code/latest` (plain text); it returned `2.7.2` on
2026-11-20, `2.8.1` on 2026-11-28, `2.9.0` on 2026-12-04 and `2.9.1` on 2026-12-09. Unlocked hosts (`client_version_kimi=latest`) resolve the target
through that pointer (`client-versions.ts`), so they install the current stable
release on the next `ckx update`. The `2.5.3` constants (`PinnedVersion` in the
wrapper, `KIMI_MIN_CLIENT_VERSION` in `kimi-auth.ts`) are only the first-launch
install version and the wrapper/API floor, not the version fleet hosts run; the
API constant also doubles as the `X-Msh-Version` header, so it deliberately
stays. No Node runtime is required.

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
repair of cxx 0.9.224 with the other personas (`~/.kimi-code`, `~/.ckx` and a
`KIMI_CODE_HOME` inside `HOME` are among the repaired paths); see
[interface-cdx.md](interface-cdx.md) beside `cxx native-entry`.

### Quota-aware provider choice

From cxx 0.9.229 an interactive `ckx` start can keep its engine or choose
another eligible provider when its pool is under quota pressure. “Remember
today” applies only to later `ckx` starts on this computer, until local
midnight. A switch opens a fresh session after the source lease is released.
`ckx run --quota-choice-reset` clears the saved choices of all four aliases.
See the [selection and quota rules](interface-api.md#provider-quota-recommendation).

### Usage and quota

Server-side, per account: `GET {base_url}/usages` with
`Authorization: Bearer <canonical access token>`. Response
`{usages:{limit_5h,limit_7d,limit_month_total,limit_month_code:{used_ratio,reset_time}}, …}`
(`limit_7d` exists only on legacy plans). The 5 h window is the short quota
window and the 7 d window the long one, so Kimi takes part in quota
observation, `quota_get`, warnings and hard-fail like Codex and Claude.

### Native argument boundaries (verified against 2.7.2, 2.8.1 and 2.9.0)

The wrapper keeps values opaque at the scope where the native parser reads them,
including `provider catalog list --filter/--url` and `provider catalog add
--api-key/--default-model/--base-url/--url`. Command- or flag-shaped values do not
become a managed sign-in, resume, help, model or permission instruction.
Hidden native `-r`/`--resume [id]` aliases select a session, and `-C` means
continue, not change directory. Native `--yes` and `--auto-approve` alias
Ask When Needed (`--yolo`), not Never Ask (`--auto`).

Kimi 2.7.x hides the `server` command (absent from root help) but keeps the full
`web` option set on it (`--port`, optional `--host [host]`, variadic
`--allowed-host <host...>`, `--log-level`, `--web-title`, `--rc/--remote-control`,
`--open`, `--json`, ...) with children `rotate-token`, `kill` and the hidden
internal `ensure-daemon [--probe]`; `web` gained `--json`; `install-app` is a
hidden command. The scoped tables follow those arities, so values spelled like a
command or flag (`-p server`, `--web-title server`, `server --web-title kill`)
stay values. `server`, `web`, `rc`/`remote` and `app` stay refused by command
name.

Native `exec-server` (including `--listen stdio`), remote environment selection
with `--environment`/`--environment-cwd`, and the native-only
`__plugin_run_node`/`__update_download` helper processes are refused before
configuration or account admission. These independent processes do not inherit
the proven managed auth, receiver and teardown lifecycle. Native `--help`
remains available; recognized helpers are never started as managed sessions.
Ordinary native `upgrade`/`update` remains owned by `ckx update`. Kimi Code 2.5.3
and 2.7.2 report bare `setup` and `install` as unknown commands. The wrapper
passes those words through, including when they are values for `--prompt`.

Kimi 2.9.0 added two hidden root options: `-w`/`--worktree [name]` (optional
value; creates or enters a managed git worktree, see Host files) and
`--worktree-base <ref>` (required value). Both are tabled, so `kimi -w server`
names a worktree `server` and `kimi --worktree-base rc -w` uses `rc` as the base
ref; neither is refused as the `server`/`rc` service, as the official 2.9.0
binary confirmed. A following flag is not the optional `-w` value
(`kimi -w -p server`). Native refuses `-w` with `-S`/`-c`/`--environment` and
`--worktree-base` without `-w`. An account-switch restart therefore drops both
options with the initial prompt and session choice: `-S <id>` alone resumes
the session and switches into its worktree (2.9.0 prints "Switched to
<worktree> to resume this session").

The checked-in help snapshot records actual 2.9.1 output (binary SHA-256
`238682d3febac908feba6777c2fc393fdbba7d7df173c532d2acc8e4d6d87aee`, source
commit `7216a4ce554d24dc36c6584ff3a763d11369764c`; restamped 2026-12-09 from
2.9.0 (all 29 scopes byte-identical), before that 2026-12-04 from 2.8.1, whose help text for all 34 scopes is byte-identical, and before that
from 2.7.2) plus separately labeled hidden option
and command evidence (`hidden_source_options`, `hidden_source_commands`).
The hidden `--socket`/`--managed-by` options of `web`/`server`/`rc` are
deliberately not tabled: those commands are refused by name before any option
is read.
`NATIVE_KIMI_ORACLE` enables a safe live-help comparison in the Go suite; neither
the snapshot nor that probe proves a live account's model entitlement.

### Non-interactive use (runner, host daemon, Wake)

`kimi -p "<prompt>" --output-format stream-json [-m <alias>] [-S <session>]`.
Prompt mode already runs in Never Ask mode: 2.5.3 rejects `-p` combined with
`--auto` (`Cannot combine --prompt with --auto.`), so headless starts never pass
`--auto`/`--yolo`. The prompt travels as argv (no prompt-file option). Its ceiling is **100000
UTF-8 bytes**, not characters: the server (`assertHeadlessPrompt`, daemon/Wake
admission), wrapper worker/daemon (`checkKimiPrompt`) and gateway adapter
(`assertRunnerPrompt`, which counts the system text too and answers 413
`prompt_too_large`) reject over-limit content before native execution.
A 25000-emoji prompt is exactly 100000 bytes; 25001 is rejected. Kimi 2.5.3 also rejects `-p` with `--plan`. The server returns
`422 permission_mode_engine_unsupported` for daemon plan starts; wrappers reject
stored Kimi plan operations before execution, never dropping the constraint.

Native session ids have the form `session_<UUID>` (keep the prefix everywhere:
resume `-S session_<UUID>`, transcript checks, server native-id validation).
Store layout: `$KIMI_CODE_HOME/sessions/wd_<cwd-slug>_<sha12>/session_<UUID>/state.json`
plus `agents/main/wire.jsonl`. The final stream-json `meta` event
`session.resume_hint` carries `session_id` and the resume command. stream-json
reports no token usage and no stop reason. Hook stdin `prompt` is an array of
content parts (`[{"type":"text","text":"…"}]`), not a string. (Verified with
2.5.3 against a mock provider, 2026-11-12.)
Exit 1 with a one-line `error:` on stderr on failure. stdout begins with
`{"role":"meta","type":"system.version","version":"…"}`.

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

The two poll commands are:
`cxx agent poll --hook UserPromptSubmit --dialect kimi` and
`cxx agent poll --hook Stop --dialect kimi`. The `kimi` dialect maps the
existing Claude ring onto Kimi's hook protocol: `UserPromptSubmit` prints the
pending-message notice as plain text on stdout and exits 0; `Stop` with pending
deliveries prints the continuation text on stderr and exits 2 (block);
nothing pending, or any error, is an empty exit 0 (Kimi hooks fail open).
A blocking `Stop` reports no turn activity (the turn goes on, and its
continuation starts with `TurnStarted`); only a `Stop` that lets the turn end
reports idle.

A blocking `Stop` starts one continuation turn. Kimi 2.8.1 and older never
call `Stop` at the end of that turn, so no idle report followed it and the
session showed as working until its next prompt. Kimi 2.9.0 calls `Stop` there
with `stop_hook_active: true` and ignores any block. The `kimi` dialect treats
that `Stop` (boolean `true` only) as a turn end: it prints nothing, exits 0,
reports idle and leaves pending mail unrung, so its once-per-message ring and
Stop chain step stay available for the next prompt or `Stop`. Verified on
2026-12-04 with the official 2.9.0 binary in an interactive PTY and a loopback
provider: the block reached the provider as a continuation turn, and the next
`Stop` carried `stop_hook_active: true`. In `-p` mode, 2.9.0 exited before the
continuation in 20 of 20 canary runs (see the 2.9.0 baseline below).

`UserPromptSubmit` also carries the credential notice (for
example "now runs on account …" after an account switch) when the mailbox is
empty.

The same ring includes operator portal deliveries via mailbox entries with
`source: "portal"`, independently of peer messages. `agent_listen` reads the
original through `agent_receiver_*` and acknowledges presentation; a ring is
not an acceptance or completion receipt. Poll hooks fail open on errors, and
an already announced portal delivery does not repeatedly block Stop.

From cxx 0.9.199 the Kimi receiver sends activity reports only when its
registration grants `capabilities.activity_v1`. With peer messaging enabled and
the Operator Portal disabled, the peer mailbox and orderly session finish remain
available. A prompt or Stop ring reads pending message IDs. The message stays
queued until a receiver claims it. Durable acceptance and an explicit task result
have separate protocol steps.

From cxx 0.9.200 a connection-owned receiver attaches its own `receiver` state
stream for the registered generation before reporting ready. The separate
session stream authenticates the launch. Losing the receiver stream ends its
readiness and triggers registration for a new generation. A server that does
not offer the receiver state stream (`control_state_protocol` 1) is refused;
there is no heartbeat-lease fallback. Kimi advertises
a waiting native turn with no idle delivery capacity. Queued messages stay in
the mailbox until the model listens, even across receiver state updates.

### Account switching (multi-account phase 2, 2026-11-28)

On by default since 2026-11-30 (operator decision: no second Kimi account exists
to test with; other installations verify it). Nothing below runs once the fleet setting
`account_live_switch_kimi` is stored as `0` (`POST /admin/accounts/live-switch/kimi`,
`{live_switch: false}`); an unset key reads as on. The two-account live check below
is still the way to verify it.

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
  account. From cxx 0.9.222 the lease states `switch_modes: ["restart"]`
  only once the supervisor runs: the first acquire carries no modes, and
  `accountpool.StartArmedSupervisor` repeats the acquire with the same
  session id and account and the modes. Server side that keeps the lease
  row (account, binding generation, pause state, ownership) and overwrites
  `switch_modes` (absent clears it), but it is a full acquire: it bumps the
  account's `last_selected_at`, ensures a fresh projection and releases the
  lease when that refresh fails (the heartbeat then re-reserves it). A
  failed statement is repeated by the next heartbeat. Before, the lease advertised `restart` at acquire and kept
  it for a launch without a supervisor, so the server could accept an urgent
  directive nobody executed. A
  restart is visible, so the wrapper acts on urgent directives only (quota
  exhausted, account paused or unverified, operator or agent request); the
  server does not send balancing moves to a restart-only scope either.
- **Refused commits (cxx 0.9.221).** A commit refused with 409
  `account_switch_target_unavailable` (also when the target's login is not
  proven right now: the server withdraws the request and says
  `withdrawn: target_unproven`), `account_switch_target_unproven` (the code
  of an explicit switch request refused for the same reason),
  `account_switch_stale`, `account_switch_unsupported_engine`, or with 401,
  drops the directive: the launch keeps its account and does not retry; an
  unchanged repeat of the same request (same `requested_at`) is not armed
  again for five minutes; a request issued again arms at once.
  Before, the Codex client's error carried no machine code, so no refusal was
  recognised and every one was retried every 15 s.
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
  before it moves the binding (2026-11-29); a renewal that fails, or a target
  whose login is not proven, answers 409 `account_switch_target_unavailable`
  with the request withdrawn, which the supervisor drops before it stops
  kimi-code (interface-api.md → *Account switch safety*).
  A resume never starts a fresh
  session.
- **One account on disk (cxx 0.9.222).** A projection is `device_id`,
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
  cannot be verified it stays stopped and the next attempt restores first. Before, a `.com` → `.ai` switch whose
  regional write failed left device id and primary credential of the new
  account under the old account's memory and config, and kimi-code was
  resumed on that mix. A regional file of an account left for `.com` stays in
  the private home; `config.toml` no longer names it.
- **Done only with a successor (cxx 0.9.222).** After a restart write the
  switch is not done, announced or its repair flag cleared until a kimi-code
  started since has reported the launch's exact native session (its
  `SessionStart` hook); the adapter implements `accountpool.SuccessorGate`,
  starts the stopped kimi-code itself and waits up to 45 s per attempt. A
  `prepare` that fails keeps kimi-code down and the launch alive: each
  supervisor attempt or a 15 s timer retries it, ten times at most, then the
  launch ends with the error. Before, `Done` ran right after the write, so a
  `Configure` failure announced a switch while only the original kimi-code
  had ever run, and the failed prepare ended the launch.
- **Notice.** Kimi cannot inject a prompt while idle. The wrapper prints
  `ckx: resuming Kimi session … after the account switch` and leaves a switch
  notice that the next `UserPromptSubmit` hook adds to the context. The
  server's ACCOUNT/1 notice says the backend restarted, or that the wrapper
  "switched in place" when the previous and the target login share device id,
  OAuth host and base URL (`kimiSwitchInPlace`, the server side of
  `LiveCompatible`; decided at commit, before the write).
- **Adoption report (cxx 0.9.222).** Neither the write nor the request to
  restart is adoption. The wrapper reports it with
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
- **A failed report is kept (cxx 0.9.222).** When the report of a quota
  refusal hits a short server outage (a 503, a restart), it is not lost: the
  launch's broker keeps it as one observation (`X-Cxx-Watchdog-Observation`,
  stored 0600 under `~/.cxx/receipts/<server>/watchdog-observations/`) and
  sends it again until the server acknowledges it; at exit Finish carries
  the newest unacknowledged one. A report whose account binding moved in
  between is dropped by a server without `failure_account_v1`, which charges
  the session's current account; from cxx 0.9.223 a server with it gets the
  replay stamped with the binding the turn ran on (`observation_id`,
  `account_id`, `binding_generation`). Details: `docs/interface-clx.md` → *Failure reports survive a
  failed upload*.
- **Quota producer.** The `StopFailure` hook runs `agent watchdog-event`. The
  Kimi dialect reads `error_type`/`error_message` (kimi-code 2.5.3 through 2.9.0:
  hook payload `errorType: error.name`, converted to snake_case).
  `APIProviderQuotaExhaustedError` (HTTP 429 with code or type
  `exceeded_current_quota_error`) reports `failure: capacity` plus
  `quota_limit: true`, so the server marks the account exhausted and requests
  an urgent move; `APIProviderRateLimitError` and
  `APIProviderOverloadedError` report capacity only and never mark the
  account. Subagent failures and other classes are not reported; that
  includes a rejected login: no Kimi error class for it has been captured, so
  cxx 0.9.223 sends no `failure: auth` for Kimi (Claude and Codex do). The capacity
  report also feeds the existing per-engine quota recovery of the session
  watchdog (`watchdog/activity`), whatever the switching setting says; the
  exhaustion marker is written whatever the setting says too (since 2026-11-29),
  so the next launch avoids the refused account. A live Kimi session gets no
  automatic continuation (`kimi-hooks-v1` has no idle delivery): its stop stays
  manual and one admin event `quota.stop.manual` says so.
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
- **`/me` shape.** Confirmed against kimi-code, not the live API:
  `packages/oauth/src/managed-userinfo.ts` `parseManagedUserInfoPayload`
  (2.8.1, commit 62402f17) requires a top-level non-empty string `user_id` and
  reads an optional `email`. The server parser accepts that plus integer ids
  and a `data`/`user` envelope; a payload without an id is `unavailable`, so a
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

### Admin API and dashboard shapes

- `/admin/kimi/*` mirrors `/admin/grok/*` (keys, settings, models, config and
  the version lock `POST /admin/kimi/version`) with `kimi` substituted; `/admin/hosts/:id/kimi-version`
  mirrors the Grok route.
- Account usage for `engine = "kimi"` (Accounts, Dashboard, `/quota`):
  `{"plan_name": string|null, "windows": [{"kind": "five_hour"|"weekly"|"month_total"|"month_code", "used_percent": number, "resets_at": string|null}], "fetched_at": string|null, "checked_at": string, "error_code": string|null}`.
  `five_hour` maps to the short quota window and `weekly` to the long one.
  Fresh 5-hour and weekly terminal quota bars mark elapsed time and color usage
  beyond that share amber. Monthly windows show usage and the reset countdown.
  From cxx 0.9.209, an answer carrying `quota_pool` (more than one account)
  also lists every account under the bar. The list uses the clx/cdx rows (see `docs/interface-clx.md` → *Pools on the card, `status`,
  `doctor` and the statusline*). The bound account is the leased one, even when
  the `/auth` answer predates the lease. Grok and Kimi keep any emulated-budget
  "pause" suggestion, because their run stays on its account. From cxx 0.9.219 a server that computes quota pace adds a dim `Pace: <line>` under the account rows and `pace | verdict=… | <line>` in the minimal form (see `docs/interface-clx.md` → *Quota pace*). Kimi pace always uses the window average (no stored history), so its confidence is low.

## Intentional deltas

- No idle push: a message to an idle interactive Kimi session waits until the
  next prompt or turn end (shown as delivery timing `after_turn`).
- No OS sandbox exists in Kimi; posture projects only `default_permission_mode`
  and `[[permission.rules]]`.
- Gateway surface disabled by default (see Identity); no native stream-json usage or stop reason.
- The server is the single refresher; local canonical auth reconciliation is explicitly refused.
- Live verification of device login, refresh and `/usages` requires a Kimi Code
  subscription credential, which the fleet secret store did not hold on
  2026-11-12; those paths are built from the 2.5.3 source and covered by mocks.
- Console sign-in (Accounts → "Sign in here") is not available for Kimi yet
  (`available: false`, `reason: "not_available_yet"`): no attended console
  login has been observed, and Kimi has no provider identity, so a renewal could
  not detect a wrong account. Upload and the one-time command remain the paths.

## CLI surface

| Command | Behavior |
|---|---|
| `run` (default) | Sync and launch Kimi with its leased access-only private runtime after the shared [startup update recovery](interface-cdx.md#startup-update-recovery) check. See [wrapper error messages](interface-cdx.md#wrapper-error-messages) for recovery guidance. |
| `resume` | Resume the native `session_<UUID>` with `-S`. |
| `sync` / `auth-sync` | Sync signed config, instructions and native Skills. |
| `status` | Report installation, API and auth readiness. |
| `doctor` | Diagnose config, binary, runtime and auth readiness. |
| `update` | Update shared cxx and the pinned verified Kimi binary, then sync. |
| `cron` | Shared host maintenance schedule. |
| `uninstall` | Remove managed Kimi content (skills, owned config keys, the memory reminder, an unedited `AGENTS.md`; [what stays](USAGE.md#uninstall--decommission-a-host)) and the installation with session fencing. A missing private installation counts as removed. An active private executable, held installer lock, redirected store path or filesystem error is reported. |
| `login` | Dedicated throwaway device login and canonical server seed. |
| `login retry` / `logout` | Retry an unaccepted protected login within 24 hours, or erase the pending login material. |
| `accounts [list\|add\|use]` | Kimi account pool (2026-11-28): `list [--json]`, `add` (isolated device login with a fresh device id, enrolled with `enroll: true`), `use <id\|auto>` (next launch). See [Account pool commands](interface-cdx.md#account-pool-commands-cdx-cgx-ckx-2026-11-28). |
| `auth-upload-auto` | Accepted no-op; hosts own no canonical refresh token. |
| `auth-reconcile` | Explicitly refused: the server owns canonical refresh. |
| `secret store SLUG --file PATH` / `--stdin` | Shared cxx 0.9.210 command: save a fleet credential through MCP `secret_store` without the value entering model context ([contract](interface-cdx.md#local-secret-store-from-a-file-or-stdin-cxx-09210)). |
| `secret exec --env NAME=SLUG -- COMMAND` | Shared cxx 0.9.220 command: replace the wrapper with `COMMAND`, with fleet secrets read through MCP `secret_get` into its environment only ([contract](interface-cdx.md#local-command-with-fleet-secrets-in-its-environment-cxx-09219)). |
| `help` | Wrapper help without launching or authenticating. |

### Emergency mode

`ckx emergency [--] [native arguments]` (cxx 0.9.184) and
`cxx emergency kimi [--] [native arguments]` run the native Kimi CLI directly.
They use the same [signed secure-host check](interface-cdx.md#emergency-mode-cxx-09141)
and require a native login in `$KIMI_CODE_HOME` (default `~/.kimi-code`).
Binary lookup checks `CKX_KIMI_BIN`, the read-only `~/.ckx/state/kimi-bin` cache,
and the native `kimi` on `PATH`.

## Engine coverage check

`api/test/unit/contract/engine-parity.test.ts` reads the TypeScript sources of the API and the
console and fails when an engine-keyed map, list or union in the API, or an engine-keyed map in the
console, names some engines but not all of them. A deliberate subset is declared in the test's
`PARTIAL` table with its reason; an entry that no longer matches the code fails too. The wrappers are
not covered by it.

## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude 2.1.92+ projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok 1.0.75+ projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle in 0.167.2; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.

## Native configuration maintenance (2026-11-17)

The Engines editor validates user `config.toml` defaults against the source-tagged
[Kimi Code 2.7.2 configuration sections](https://github.com/MoonshotAI/kimi-code/tree/56145f849caa305d42acd09b67fb65d11146f887/packages/agent-core-v2/src)
(reviewed 2026-11-20; 2.6.2 was the previous baseline, and the only section
added since is `[hosts]`, see below).
Fixed root and nested keys reject unknown settings, wrong types and ignored
retirements. Map names (provider/model aliases, headers, environment variables,
secondary-model aliases) remain literal, including dots; validation executes no
hook, helper, provider request, remote launcher or optional service. It preserves
explicit false/zero values and does not insert native defaults. Integer fields
also require lossless JavaScript integers (at most 9,007,199,254,740,991), matching
the native TOML parser; unsafe historical numbers remain visible for correction.

The inventory covers default model/provider, permission/plan defaults, skill and
agent paths, telemetry/session-title/survey flags, providers/models and model
overrides, model catalog refresh, thinking, loop control, token counting,
task/background, subagent/swarm timeouts, MCP timeouts, identity, tool selection,
read/image limits, database/search/watch, workspace trust requirement,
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
| MCP timeout/reconnect fields | Integer milliseconds 1–2,147,483,647; `startup_wait_ms` (2.9.0) 0–2,147,483,647 |
| `experimental` | Flat flags are booleans; `cli` / `desktop` (2.9.0) are only flag tables of booleans |
| Model context/input/output and read/image limits | Positive integers, including model `overrides`; identity/routing fields are rejected in model overrides |
| Permission rules | `allow|deny|ask`, nonempty native pattern, persistent `user|project` scope; transient turn/session scopes are ignored by the user consumer and rejected here |
| Hooks | Native event enum, nonempty command, optional string matcher, integer timeout 1–600 seconds; unsupported hook fields rejected |
| Services | Only `moonshot_search` / `moonshot_fetch`; unsupported service names cannot be silently ignored |

`default_provider` and `model_catalog` (including `refresh_on_start = false`) are
real settings already present in the source-audited **2.5.3** baseline. That
recovery/default floor remains unchanged. Provider `search_url` / `feedback_url`
and a literal `secondary_model.models.primary` pool entry require an observed
**2.6.2+** client (conservative source-audited gate): 2.5.3 lacks those provider
fields and reserves the pool name `primary`. Provider/header names that merely
contain those strings do not trigger a gate. Admin authoring/preview remains
independent of installed hosts; delivery of these additions to an old or
unreported host fails with the required version and `ckx update` instruction.
A provider with `type = "bedrock"` (new in 2.7.0) requires an observed **2.7.0+**
client in the same way (`kimiNativeMinimum` returns `2.7.0`, also when a
`search_url` is present). The gate matches the exact type string on any provider
entry; a provider or model that is merely named `bedrock` or has an empty or
other `type` does not trigger it. AWS credentials come from the host's shell
credential chain, not from this configuration.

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
`task.max_running_tasks` / `background.max_running_tasks`, which 2.5.3 supported
but 2.6.2 removed without a replacement. This removes those historical
concurrency limits from generated settings, including on baseline hosts.
Other engines, literal map names, sibling settings and historical TOML body/hash
snapshots are preserved. New input cannot reintroduce removed keys.
Internal environment-bound `cron` controls and `thinking.forced_effort` are not
persistent user settings; the latter uses `KIMI_MODEL_THINKING_EFFORT`, while
`thinking.effort` remains the user default. The `[hosts."<name>"]` section
(2.7.0+: `host`, `name`, `enabled`, `identity_file`, `remote_bin`) is refused with
its own reason: it is consumed only by Kimi's web/desktop server SSH-host
bridge, which is outside the managed `ckx` lifecycle. Other unknown keys keep the
generic "unsupported user setting" error.

Verification used official SHA-256-verified Linux x64 binaries: 2.5.3
`fba921820696dfa3ed5951c26e6d5cb307cd3929bf8b76215caf510fa8265090`
and 2.6.2 `c2070d77947b000016d1bc9c189f2e258c51f29d5f9eb537388cc44fa61c5856`.
Isolated `doctor config` accepted rendered positive fixtures and rejected wrong
plan/thinking types, negative attempts and unknown hook event/invalid timeout;
validation did not execute marker hooks. Generated configs retain the existing
fleet privacy defaults (`telemetry = false`, `auto_session_title = false`,
`disable_feedback_survey = true`). Doctor warns that the last two top-level
keys are ignored by its v2-core inventory. That warning is not proof that these
client-wide settings are ineffective: `app/config/toml.ts` maps snake_case to
camelCase; `ConfigRegistry.validate` preserves unregistered domains,
`ConfigService.buildValidated/getAll` retains them, and
`packages/node-sdk/src/v2/config-mapper.ts` explicitly projects
`autoSessionTitle` and `disableFeedbackSurvey`. The TUI's
`maybeAutoGenerateSessionTitle` reads `harness.getConfig().autoSessionTitle`,
`utils/survey-setting.ts` reads/migrates `disableFeedbackSurvey`, and
`packages/product/src/session-rating/node/session-rating-host.ts` checks that
same setting. SDK tests round-trip both TOML fields. The 2.5.3 tag has the same mapper
entries and TUI/product consumers; its core config service/TOML mapping is
byte-identical to 2.6.2. These are source-inspected
consumer contracts; the doctor warning is a diagnostic scope limitation, not a
retirement. Removing the flags could re-enable title/survey behavior. Native
oracle tests allow precisely those two known warnings and reject unexpected
ignored top-level fields.

Doctor also accepts ignored obsolete
fields, so doctor success alone does not prove consumer support: the source
inventory establishes removals and version gates. No authenticated inference,
remote execution or real optional-service activation was performed.

Regular 2.6.3 appeared during this audit (2026-11-17T15:15:21Z). Its source has
no configuration-schema/event-enum change relative to 2.6.2; its binary manifest
was unavailable during the release freeze. The `AgentExternalHooksService` diff
moves blocking `Stop` hooks from step completion to a serialized completed-turn
queue with a separate abort controller, tracks hook continuations and adds turn,
step and usage facts. `UserPromptSubmit` and the managed hook's
`session_id`/`hook_event_name` inputs and stderr/block result contract stay
compatible. This is source-inspected timing/continuation behavior, not a proven
managed regression or an end-to-end receiver acceptance result.

### Reviewed baseline moved to 2.7.2 (2026-11-20)

Stable 2.7.2 (tag commit `56145f849caa305d42acd09b67fb65d11146f887`,
2026-11-20T09:06Z) is what `/latest` serves. Against 2.6.2 its upstream
`config-manifest.toml` differs by exactly one new section, `hosts`; type and
range checks are unchanged, and no option was removed or deprecated. The central
schema, the Bedrock gate and the `[hosts]` refusal above cover that delta. 2.7.1
and 2.7.2 only fix Web-UI effort/composer behaviour. Native `doctor` on 2.7.2
accepted a managed-style config and one with a Bedrock provider plus `[hosts]`;
as before, doctor success does not prove consumer support. From 2.7 a
`permission` or `[environments]` section that fails native validation falls back
to defaults or the last-known-good value with diagnostics only, so central
validation remains the gate.

The model-consumer fixture (`api/test/fixtures/kimi-native-2.6/`, directory name
kept) now executes the 2.7.2 `packages/core/src/llm/thinking.ts` and
`catalog-runtime.ts` with recorded SHA-256 digests. The consumers moved to the
nested `LlmModelSpec` shape; the semantics for rendered metadata (always-thinking
K3.1 Pro, image-but-not-video `k3-256k`, Highspeed without adjustable efforts)
are unchanged.

### Reviewed baseline moved to 2.8.1 (2026-11-28)

Stable 2.8.1 (tag commit `62402f173c5a838a1c1f8fa263b637a22486fa39`; 2.8.0
`46d9085f37c1b145ccfc82a24387e26aa940e94f`, 2.7.3
`a8f643ad2e7f197d6ec4409b7cdad8a544afad86`) is what `/latest` serves, so
unlocked hosts already receive it. Against 2.7.2: no configuration key or
provider type was added, removed or renamed (the node-sdk `config/schema.ts`
change is a refactor; `config-manifest.toml` is unchanged); `kimi doctor config`
gives identical verdicts for a fleet-shaped config (`[hosts]` and
`[secondary_model].force` are rejected exactly as before); `--help` of 34
command paths is byte-identical; `apps/kimi-code/src/cli/*` and login/OAuth are
unchanged. The snapshot gained the `import-sessions` and `install-desktop` help
bodies (both already in the command table). The experimental flags
`KIMI_CODE_EXPERIMENTAL_SUBAGENT_FORK` and `KIMI_CODE_EXPERIMENTAL_TOOL_SELECT`
were removed upstream; the repository never referenced them. No gate, migration
or behaviour change.

Print-mode `Stop` evidence. `TestKimiNativeHooksCanary` (loopback provider,
temporary home, `CXX_KIMI_CANARY_BIN`) passes on 2.5.3, 2.6.3, 2.7.2 and 2.8.1:
it requires the provider to receive the `UserPromptSubmit` marker and a later
request carrying the blocking `Stop` hook's stderr marker (exit 2). So `-p`
mode can run the Stop continuation turn on 2.7.2 and 2.8.1. It is not
deterministic, which reconciles with the 2.7.2 repeat-run note below (Native hook acceptance, 2026-11-21): repeated
2026-11-28 runs of the single test passed 20/20 and 8/20 on 2.8.1 and 6/20 and
13/20 on 2.7.2 (one 12-run batch on 2.8.1 contained a failure), the failures
being runs where the process exited before consuming the Stop notification. A
print-mode Stop callback therefore still provides no delivery guarantee.

Exit code 4 (session held by another process) is documented for print mode. The
wrapper has no special handling for it: the receiver resumes sessions with
`-p … -S <id>` (agentbus `worker.go`; the reboot path also passes `-S`) and
treats any non-zero exit as a failed run. Behaviour against a session held by a
live interactive process was not tested, and nothing in the code prevents the
receiver from targeting such a session.

Open points (unchanged, no code change):

- Managed OAuth catalog refresh (`packages/oauth/src/model-alias-merge.ts`)
  replaces remote-owned model fields (`maxContextSize`, `capabilities`,
  `displayName`, `supportEfforts`, `defaultEffort`); only `[models.X.overrides]`
  survives. The fleet renders those at the top level of the model table
  (`kimiSettingsDocument` in `client-config.ts`), so a refresh can replace them
  until the next sync. Same on 2.7.2; not verified empirically (needs OAuth).
  Whether `[models.X.overrides]` is honoured at the 2.5.3 floor is also
  unverified. Each sync that carries a managed config body or owned paths runs
  `SyncConfig` (`app/kimi/main.go`, `internal/kimi/config.go`), which merges the
  managed partial into `config.toml` again, so the exposure is the window until
  the next sync. That the native refresh rewrites the same `config.toml` (as
  opposed to a separate state file) was not verified.
- Operator decisions still open: default efforts (provider default `high` for
  K3.x and `max` for `kimi-for-coding` versus the fleet's inverse). New
  evidence: the fleet always writes `[thinking].effort` from the registry
  default, and a mock-provider run on 2.7.2 and 2.8.1 showed
  `[thinking] effort = "max"` wins over the model's `default_effort`, so the
  registry default is what reaches the provider. `kimi-for-coding` context is
  1,048,576 in the provider table versus 262,144 in the fleet registry.
- Provider names behind the aliases (official model table, 2026-11-28):
  `kimi-for-coding` is K2.8 Preview and `kimi-for-coding-highspeed` is K2.7 Code
  Highspeed. Fleet labels stay alias-neutral because the alias target moves.

### Reviewed baseline moved to 2.9.1 (2026-12-09)

Stable 2.9.1 (tag `@moonshot-ai/kimi-code@2.9.1`, commit
`7216a4ce554d24dc36c6584ff3a763d11369764c`, published 2026-12-07) is what
`/latest` and npm `latest` serve; the runner image pins it. It is three bug
fixes on top of 2.9.0: the help text of all 29 scopes is byte-identical, so the
argument-boundary table below is unchanged, and `TestKimi*` (including
`NATIVE_KIMI_ORACLE` against the 2.9.1 binary) passes. CDN manifest SHA-256
`6326200748288a5107c4ef2a09e239511205ed0e6f270b81665b08bbbc459054`;
linux-x64 `238682d3febac908feba6777c2fc393fdbba7d7df173c532d2acc8e4d6d87aee`,
linux-arm64 `844819ccea479e5dfa4e96be4cba77c958fc94b109fa6bd40cd8838376567236`.
The 2.9.0 review below stays the record of the configuration and hook deltas.

### Reviewed baseline moved to 2.9.0 (2026-12-04)

Stable 2.9.0 (tag `@moonshot-ai/kimi-code@2.9.0`, commit
`914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58`, published 2026-12-03T12:15Z) is
what `/latest` serves, so unlocked hosts install it on their next update.
CDN manifest SHA-256 `934e7a7899e465d1bf908127b227768facd1722b7c8f6ff92cb840847d9ee2b6`;
linux-x64 `1ff0f4d4f4b335de88739e0c5e83ea139f4da813cc76e784f7d764dad350b39f`,
linux-arm64 `756d39a48277665f0aa2ec09e424eab5147168624f6850ac839bfb298a4e3f70`.

Configuration delta against 2.8.1 (`config-manifest.toml`, configSection
sources, and native `doctor config` on the official 2.5.3, 2.8.1 and 2.9.0
binaries):

- `[experimental]` is now a strict object of two flag tables, `cli` and
  `desktop` (`beta = true` inside one is the Beta master switch). Flat booleans
  are still read and copied into both tables (`notify_user` into `cli` only).
  2.5.3 and 2.8.1 reject a config with either table (`experimental.cli:
  expected boolean, received object`), so `kimiNativeMinimum` returns
  **2.9.0** for any table value and delivery to an older or unreported host
  fails with the `ckx update` instruction. 2.9.0 rejects a flat boolean named
  `cli` or `desktop` (`expected record, received boolean`); central validation
  rejects it too, with its own reason. 2.8.1 registered no flag with either
  name, so such a value had no effect there. Stored settings are
  validated again when they are rendered: a stored flat `experimental.cli` or
  `experimental.desktop` now fails that host's render with the same reason
  instead of reaching a 2.9.0 host that would reject it. Remove it in the
  editor.
- `[mcp] startup_wait_ms` (integer 0–2,147,483,647, default 2000, env
  `KIMI_MCP_STARTUP_WAIT_MS`) and `providers.<name>.display_name` (string) are
  accepted without a version gate: 2.5.3 and 2.8.1 accept and ignore both
  (doctor OK), and the wrapper writes `startup_wait_ms` into every launch's
  private config itself (see Host files above).
- `[mcp] default_deferred` keeps its type, but its default flipped from false
  to true. `[auto_review]` (removed in the release notes) existed only in 2.9.0
  canaries, so there is nothing to migrate.
- Hook schema and the 20-event enum are unchanged.

Native `doctor config` on 2.9.0 accepts a rendered config with flat flags,
both flag tables (including a dotted literal flag name), `startup_wait_ms = 0`
and a provider `display_name`; 2.8.1 rejects the same file on the two tables
only. Privacy defaults are unchanged (`auto_session_title`,
`disable_feedback_survey` and the doctor warning as described above).

Other 2.9.0 changes, source-inspected unless stated:

- Hooks: `Stop` now carries `response_text`, `transcript_path` and
  `stop_hook_active` (see Receiver); `UserPromptSubmit` still appends plain
  stdout and also accepts structured `hookSpecificOutput.additionalContext`;
  `SessionStart` injects structured `additionalContext` (not plain stdout) and
  is awaited before the session settles, so `agent native-session` latency
  adds to startup; `PreToolUse` / `PostToolUse` gained `updatedInput` /
  `updatedToolOutput`, which the fleet's silent activity hooks never emit. The
  fleet keeps its plain-text ring and the per-launch identity in `AGENTS.md`.
- Print-mode `Stop` (measured): `TestKimiNativeHooksCanary` with
  `CXX_KIMI_CANARY_BIN` set to the official 2.9.0 binary failed 20 of 20 runs.
  In `-p` mode the 2.9.0 process exits before any continuation turn (one
  provider request). In six further manual runs with `SessionStart`,
  `TurnStarted`, `Stop`, `Interrupt` and `SessionEnd` hooks, `Stop` was
  invoked in three (with `stop_hook_active: false`) and `SessionEnd` in none,
  so a headless run cannot rely on either hook for its idle report. The same test passed 20 of 20 on 2.8.1 in the same session
  (earlier 2.8.1 batches: 20/20 and 8/20). A blocking `Stop` in a
  headless run therefore spends that message's Stop ring without the model
  seeing it; the message stays queued in the mailbox for a later prompt or
  `agent_listen`. The interactive TUI runs the continuation (see Receiver).
- MCP: tool baseline frozen after `[mcp] startup_wait_ms` (see Host files);
  `[mcp] default_deferred` now defaults to true.
- Home: new `worktrees/` (linked, see Host files) and an
  `experimental-migrations.json` marker on the legacy Tower migration path
  (harmless in the private home). Session buckets `wd_<slug>_<sha12>` are now
  derived from the project root, so worktrees share the main checkout's
  bucket; transcript checks glob `sessions/*/<id>/` and are unaffected, and
  `projects.json` keeps `schema_version = 2`.
- CLI: `--help` of all 34 snapshot scopes is byte-identical to 2.8.1; the only
  new hidden options are `-w`/`--worktree` and `--worktree-base`. `-S` now
  resumes a session of the same project from another directory and switches
  cwd. New env `OSC7577_TOKEN` and new per-feature
  `KIMI_CODE_EXPERIMENTAL_*` flags (for example `CONTEXT_INSPECTOR`,
  `SESSION_MENTIONS`) pass through unchanged, like the existing
  `KIMI_CODE_SWARM` and `KIMI_CODE_TUI_FULL_SCREEN`;
  `tui.toml` (fullscreen default) stays native-owned.
- Unchanged: stream-json meta events, `-p` with `--auto` refused, the
  StopFailure error class names (now in `provider-catalog/errors.ts`), the
  scoped OAuth slot derivation, and the access-only projection contract
  (`oauth-manager.ts` reloads storage per call; an empty refresh token fails
  before the tombstone path).
- Models: the official table (2026-12-04) lists the same six ids with no
  deprecation, so the catalog and tiers are unchanged. Still open for the
  operator: fleet default efforts versus the provider defaults (K3.x `high`,
  `kimi-for-coding` `max`); `kimi-for-coding` context 1,048,576 upstream versus
  262,144 in the fleet; the managed OAuth catalog refresh replacing top-level
  model fields; and whether rendered capabilities should declare
  `dynamically_loaded_tools`, which needs the live catalog's
  `tools.dynamic_load` per model.

Business workspaces (2.9.0). The new `/workspace` command switches between a
personal and a business workspace through a token grant
(`urn:kimi:params:oauth:grant-type:workspace_switch`, form `business_id`) that
needs the refresh token. Managed sessions hold an access-only projection, so
`/workspace` fails there with "has no refresh_token; re-login required". That
is the intended result of the server being the only refresher, not a defect;
a workspace change needs a new enrolment of that login. `/me` now also returns
`workspace_name`, but the fleet identity stays `<oauth_host>:<user_id>`
(`kimi-identity.ts`): a personal and a business login of the same user count as
one identity. Whether quota and `/usages` are scoped per workspace is unknown
without a business account.

Revoked business membership (open). 2.9.0 maps a refresh answer carrying
`REASON_BUSINESS_MEMBER_REMOVED` or `REASON_BUSINESS_MEMBER_DISABLED`
(`packages/oauth/src/business-membership.ts`) to "log in again"; it already
treated every 401/403 refresh failure as unauthorized in 2.8.1. The server
refresher (`refresh-owner.ts`) maps only `error = invalid_grant |
invalid_client` to `login_required`; any other refused refresh becomes
`uncertain` (`provider_outcome_unknown`). Client source shows which positions
the CLI tolerates, not what the provider sends, and no revoked-member refresh
answer has been captured, so the server classification is unchanged. A
captured payload is needed before such an account can move to
`login_required` instead of `uncertain`.

Organization-managed policy (new in 2.9.0, `managedPolicyService.ts`). Kimi
reads a fixed OS scope, `/etc/kimi/code/` on Linux and
`/Library/Application Support/Kimi/Code/` on macOS, that neither env nor user
config can redirect. It applies only root-owned files that are not group- or
other-writable. Its `config.toml` and `config.d/*.toml` outrank the user
`config.toml` and env; `AGENTS.md`, `rules/*.md`, `mcp.json` and `plugins/`
add managed instructions, servers and plugins. `policy.toml` can restrict the
fleet: `hooks.allow_managed_only = true` ignores every user hook, so the
receiver (`kimi-hooks-v1`), session binding and activity reports stop;
`hooks.disabled` turns off single events; `mcp.allow_managed_only = true`
drops the user `mcp.json` servers, including the fleet MCP (`ckx`) and
`cxx-agent`, and `mcp.allowed_servers` / `denied_servers` (exact names or `*`
patterns) can exclude either. It can also limit models, permission modes,
tools and plugins. The fleet does not author this scope: it is OS-admin owned
and would need its own policy deployment contract. `ckx doctor` shows an
"Org policy" row when the directory exists and warns, without writing
anything, when `policy.toml` disables a fleet hook event or excludes `ckx` or
`cxx-agent`.

### Native hook acceptance (2026-11-21)

The opt-in `TestKimiNativeHooksCanary` ran the official Linux x64 Kimi 2.7.2
binary with `-p probe --output-format stream-json`, an isolated home and a
loopback provider. The provider received the `UserPromptSubmit` marker and a
subsequent request carrying the blocking `Stop` hook's stderr marker. All three
hook events (`SessionStart`, `UserPromptSubmit`, `Stop`) carried the stream's
session ID, working directory and client type. The CLI wrote its transcript.
Use a canonical absolute temporary directory for this check.

Repeated headless runs showed that the process can exit before consuming a
blocking Stop notification. Nine of twelve serial runs with Kimi 2.7.2 and the
same loopback provider sent the second request. In a separate twelve-run set
with hook event recording, three sent a second request, seven exited after the
Stop hook wrote its marker, and two exited before a Stop invocation was
recorded. A callback marker and process exit provide no delivery acknowledgement.
A new unit of work still needs its ordinary durable claim and explicit result.
On 2.6.2 the earlier probe
observed no `Stop` invocation in print mode.

A separate 2.7.2 check launched the native interactive CLI on a Linux PTY
with a disposable home and a loopback streaming provider. After a typed prompt,
the first request contained the `UserPromptSubmit` hook output. The next request
contained the blocking `Stop` hook's stderr. All three hooks reported one native
session with client type `kimi_code_cli`. Both checks use synthetic inference.
Live subscription entitlement and end-to-end fleet delivery still require
provider and receiver acceptance.

## Session housekeeping

Kimi sessions live in the durable base home, `~/.kimi-code` or the user's own
`KIMI_CODE_HOME` (the private per-launch home links `sessions/` and `cache/`
into it). Housekeeping works there, never in a private home.

`ckx housekeeping status`, `ckx housekeeping run --dry-run`, and `ckx housekeeping run` inspect or remove local native sessions using the centrally signed/current effective policy. `--json` returns structured results; `--engine kimi` selects Kimi when using `cxx`. `ckx housekeeping pin UUID` and `unpin UUID` manage local protection. Automatic upkeep uses the existing cxx coordinator, at most daily after success; an engine in use retries on later maintenance ticks.

Default: enabled, 30 days inactivity, 5 GiB session files per engine/local user, with budget removal only after 7 days. The same protection rules as the other engines apply: native pins, incomplete metadata, fleet resume/wake/recovery bindings and the last session of a fleet address that can still be resumed are kept (`docs/interface-clx.md` → *Session housekeeping*).

A session is a directory `sessions/<project>/<uuid>/`. Its `state.json` (or `session-meta/state.json`) must be version 2 and name the same id; `custom.parent_session_id` links a subagent session to its parent, which then share newest activity and protection, and `custom.pinned` is the native pin. A missing state file protects the session (`incomplete_native_metadata`); an unknown version, a mismatched id or an invalid parent stops the run (`unsupported Kimi session state`). Removal also drops the session's lines from `session_index.jsonl` (`sessionId`) and deletes the derived indexes `sessions/.index-cache` and `cache/query-store`, which Kimi rebuilds from `state.json` at its next start. Provider auth, config, `AGENTS.md`, skills and worktrees are not touched.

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

Replacement of an ordinary delivery with a missing transcript requires the signed-in admin action or `agent_fresh_start_approve` with the MCP operator bearer plus a host credential. A peer or wake cannot grant a replacement.

Receiver health distinguishes transport `ready` from `immediate_admission`:
`available` means budget remains (other native and receipt gates still apply),
`budget_exhausted` means the conservative busy-spell slot is spent or awaits a
proven idle boundary, `unsupported` means no negotiated native insertion, and
`after_turn_only` describes Kimi's hook lane. Check `immediate_next_action`.
During active work, `agent_wait(conversation_id)` reads known-conversation
coordination without finishing the accepted task. Otherwise yield at a natural
safe boundary, retaining the original work claim. An MCP tool boundary, listen,
or reconnect does not reset the immediate-delivery budget.

## Boot card contents (cxx 0.9.185)

`ckx` follows the unified boot card described in `docs/interface-cdx.md`:
provider account, confirmed session name, model-policy rewrite, host daemon and
communicator state render inside the card instead of as separate startup lines.

From cxx 0.9.234 a truecolor terminal shows this card in the launchpad's nebula
skin, and an interactive launch plays a short warp-in; both are described in
`docs/interface-cdx.md`, other terminals keep the plain card. Kimi bars carry no forecast ghost because Kimi readings have no projection.

Kimi uses the shared Portal messaging contract. Send `important: true` on `agent_portal_say` or `agent_receiver_reply` for a red inline highlight. The first successful `agent_receiver_reply` finishes the instruction; interim acknowledgements go to `agent_portal_say`. See [Agent chat](agent-chat.md#finishing-an-instruction).
