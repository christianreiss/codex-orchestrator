# Codex / Claude / Grok / Kimi Auth Runner

Lightweight HTTP microservice that validates an `auth.json` and drafts/revises skills by running the Codex, Claude, Grok, or Kimi CLI inside an isolated temp `$HOME`. Intended to run on the internal Docker network (no host ports).

All four engines are supported:

- **Codex** path uses `/usr/local/bin/codex exec` with the installed Codex Rust CLI.
- **Claude** path uses `/usr/local/bin/claude --print` with the installed `@anthropic-ai/claude-code` npm CLI.
- **Kimi** path uses Kimi Code 2.11.0 stream-json in a private `KIMI_CODE_HOME`, with access-only credential projection and all native tools denied. The server alone owns refresh.
- **Grok** path uses the pinned official `grok` CLI with `--prompt-file` and JSON output in an isolated, access-only `GROK_HOME`; the server owns Grok refresh, so the runner never spends a refresh token.
- Skill/memory/project endpoints accept an `engine: "codex" | "claude" | "grok" | "kimi"` field in the request body (defaults to `codex` for back-compat).
- A dedicated `POST /verify-claude` endpoint validates Anthropic API keys against
  `api.anthropic.com/v1/messages`, and validates Claude Code OAuth credentials
  through the native Claude CLI so account-login tokens are not treated as public
  API keys.

## Source layout

`app.py` keeps the FastAPI app, the request models of `/verify`, `/refresh-*`
and `/exec`, the shared-secret guard, the routes and the `/exec` flow. Each
engine has one module with the same function names (`prepare_env`,
`build_command`, `parse_result`, `run`, `version`, `verify`): `codex.py`,
`claude.py`, `grok.py`, `kimi.py`. `assist.py` holds the skill and project
drafts, `engines.py` the engine dispatch the drafts and Chatty share, and
`engine_env.py` what every engine module shares (home parent, minimal
subprocess environment, how a failed probe is classified). The `Dockerfile`
copies modules by name; `test_dockerfile_claims.py` fails when one is missing.

`chat_app.py` is a second app in the same image (`entrypoint.sh chat`), with its
own `chat_*.py` modules; see "Chat runner" in `docs/auth-runner.md`.

## Build

```bash
docker build -t codex-auth-runner -f runner/Dockerfile runner
```

The image bundles:

- Kimi Code 2.11.0 from the official versioned binary manifest, with SHA-256 verification and a version assertion (`install-kimi.sh`, amd64/arm64).
- Grok Build 1.0.116 from the official `@xai-official/grok-linux-{x64,arm64}` native package, installed by `install-grok.mjs` using Node's built-in Brotli decoder.

- The Codex CLI (default `rust-v0.180.0`, musl builds; see `CODEX_TAG` in `runner/Dockerfile`). The pin has to stay in step with the fleet's codex target so probes and gateway requests run the same model catalog as real hosts. Confirmed on 2026-10-15: 0.154.0 rejects `gpt-6.1-sol` with ChatGPT credentials; 0.162.1 completes the same prompt with the same refresh-stripped credentials. Confirmed on 2026-12-12: 0.175.0 and 0.177.0 reject `gpt-6.3-astra`; 0.177.1 and 0.177.3 answer it. Override via build args `CODEX_TAG`, `CODEX_VERSION`, `CODEX_ASSET_AMD64`, `CODEX_ASSET_ARM64`, `CODEX_SHA256_AMD64`, `CODEX_SHA256_ARM64`. Supported `TARGETARCH` values are `amd64` and `arm64`.
- Node.js 22.24.0 plus `@anthropic-ai/claude-code@2.1.358` (installed globally), so `/verify-claude` and the Claude `exec` path work without extra setup.

Codex and Node archives are checked against pinned SHA256 digests. Claude Code is installed from npm by exact version, and the binary npm places behind `claude` must then match the pinned SHA-256 of the glibc platform package's native binary for the build architecture (`CLAUDE_CODE_SHA256_AMD64` / `CLAUDE_CODE_SHA256_ARM64`); this check runs after npm's postinstall, so it fails a substituted binary rather than preventing the install script from running. The official Grok native package is pinned to 1.0.116 with separate Linux amd64/arm64 sha512 integrity digests, verified against the exact
platform dependencies of `@xai-official/grok@1.0.116` on 2026-12-25 (both digests also checked by hashing the downloaded packages), and only `package/bin/grok.br` is decoded; npm lifecycle scripts are never run. All four CLIs must report the expected version after installation; a missing, unreadable, or mismatched binary fails the build. There is no `|| true`. The base image is pinned by multi-arch index digest — `scripts/update-base-images.sh` refreshes that pin and the Node/Codex checksums together.

These are runner execution pins, separate from host minimum-version and private-install fallback policies. Verified 2026-12-25: Codex 0.180.0 (latest GitHub release, published 2026-12-23T01:47:07Z, tag commit `cc8ab2ea5654c15673ca3095fee461c88429a0c3`; the two musl release asset digests in `runner/Dockerfile` were verified by hashing the real downloads and match GitHub's published digests; 0.177.3 is the fallback pin if 0.180.0 has to be held back: amd64 `bd983f2a0525cef736287e86eccc741b51867252eea891ecc2967ad6c83e191a`, arm64 `88db59695c8cf9637ae9ac9978e037d969d11c1d862f7e26847af44803746080`); on 2026-12-25 Claude 2.1.358 is npm `latest` and `next` (published 2026-12-24; vendor `stable` is 2.1.352; Claude Opus 5.6 / Sonnet 5.6 need Claude Code >= 2.1.354; main package integrity `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==`; the two native binary digests in `runner/Dockerfile` were verified by hashing the binaries of the real `claude-code-linux-x64` / `claude-code-linux-arm64` 2.1.358 packages, whose npm integrity values matched the registry); on 2026-12-25 Grok 1.0.116 (published 2026-12-17) is npm `latest` and `x.ai/cli/stable` (`alpha` is 1.0.120; verified against `@xai-official/grok@1.0.116`, whose two platform package integrity values match `install-grok.mjs`). Local channel labels do not change the distributed version.

Kimi 2.11.0 uses the verified versioned manifest and Linux binaries. Verified 2026-12-25: `code.kimi.com/kimi-code/latest` reports 2.11.0 (released 2026-12-23, tag `@moonshot-ai/kimi-code@2.11.0`, commit `5ee2c92e37516b7cb4dbc3315d1e6de9959caee2`), whose CDN manifest (SHA-256 `691874f492fc10c3d49966d67987cbda75ff94bb2d97cb9346c4d924768a6614`) lists the linux-x64 binary SHA-256 `6c2beb8e2c9aa8f5e98e5d0aca1be6e760a489943ad859946ae5bb61939210f6` and linux-arm64 `1a404e7b5918590c03454d99b323cdffb8334752fef20bee955000f7dbf557e3` (`install-kimi.sh` pins both digests for 2.11.0, refuses a manifest whose checksum differs from the pin and any other version before downloading; both digests were checked by hashing the real downloads on 2026-12-25). The manifest also lists a `zstd` object per platform, which the installer ignores. 2.11.0 makes the value of `-p` optional and adds `--stdin` and `--file` as prompt sources. Against a loopback provider it emits `system.version`, the assistant message and `session.resume_hint` as before; it was not proven against a real account, and the arm64 binary was hashed, not run. Neither the vendor discovery endpoint nor global recovery minimums are changed by this image pin.

2.11.0 also asks Moonshot (`POST <base>/client_configs`) for prompts at every start. The runner's `cloud_instructions = false` turns off the main agent's instructions (`model_system_prompt`); `probe_no_tools.py` fails when that request is made. The second one, `business_system_prompt`, are the instructions an administrator publishes for a Kimi business workspace. Kimi has no switch for it (2.10.0 sends it too): a turn waits up to 5 seconds for the answer, and an account in such a workspace runs under those instructions.

The image records what it installed in `RUNNER_CODEX_VERSION`, `RUNNER_CLAUDE_VERSION`, and `RUNNER_GROK_VERSION`, `RUNNER_KIMI_VERSION`, and names the engines it must have in `RUNNER_REQUIRED_ENGINES` (`codex,claude,grok,kimi`). `entrypoint.sh` and `app.py` both refuse to start when one of those is absent or has drifted, so a runner can never advertise an engine it cannot actually run.

## Run (standalone)

```bash
# RUNNER_SHARED_SECRET must already be exported for authenticated requests.
docker run --rm --name codex-auth-runner --env RUNNER_SHARED_SECRET \
  --publish 127.0.0.1:18080:8080 codex-auth-runner
```

The container serves FastAPI via uvicorn on `0.0.0.0:8080`. This standalone
example exposes `GET /health` at `http://127.0.0.1:18080/health`. In Compose,
the API reaches the runner on the project network at `auth-runner:8080`.

## Tests

```bash
cd runner
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
PYTHONNOUSERSITE=1 python -m pytest -q
ruff check .
```

`PYTHONNOUSERSITE=1` keeps pytest plugins from the user site out of the run
(CI has none). A plugin such as `pytest-homeassistant-custom-component` installs
autouse fixtures that block sockets and event loops, which fails the loopback
test in `test_advisor_bootstrap.py` and errors most others.

## Environment variables

- `CODEX_SYNC_BASE_URL` (optional) — passed to the probe process; defaults to `http://api` when unset.
- `ANTHROPIC_API_BASE` (optional) — Anthropic API base URL used by `POST /verify-claude`; defaults to `https://api.anthropic.com`.
- `RUNNER_SHARED_SECRET` (required) — every POST and `GET /chatty/capabilities` require header `X-Runner-Auth` with an exact secret match. The guard fails closed: a wrong or missing header returns HTTP 401, and an unset `RUNNER_SHARED_SECRET` returns HTTP 500 rather than skipping auth. `GET /health` and the readiness GETs answer without the secret.
- `RUNNER_HOME_PARENT` (optional) — parent directory for the isolated temporary runner `$HOME`; the bundled image sets it to `/dev/shm`, `docker-compose.yml` to `/runs`. With `/tmp` that is the only writable path of the confined container (`docs/auth-runner.md` → *Container limits*).
- `RUNNER_REQUIRED_ENGINES` (optional) — comma-separated engines that must be installed and answering `--version` before the process serves traffic; the bundled image sets it to `codex,claude,grok,kimi`. Unset means "whatever is installed is fine", which suits a source checkout but never an image. An unknown name here is a startup error, not a warning.
- `RUNNER_MAX_IMAGES` (optional, default `8`) — how many images one `/exec` request may attach.
- `RUNNER_MAX_IMAGE_BYTES` (optional, default `10485760`) — per-image ceiling. For a data URL the encoded length is checked *before* decoding, so an oversized payload is refused without being materialized in memory.
- `RUNNER_MAX_IMAGE_TOTAL_BYTES` (optional, default `33554432`) — aggregate ceiling across one request, so many images that each fit cannot add up past it.

  All three are read once at import. An unparseable or out-of-range value fails startup rather than silently restoring the default.
- `RUNNER_CODEX_VERSION` / `RUNNER_CLAUDE_VERSION` / `RUNNER_GROK_VERSION`, `RUNNER_KIMI_VERSION` (optional) — the versions the image installed. When set, a CLI reporting anything else is treated as unavailable, so a hand-patched container cannot silently answer probes with a different CLI than the one that was verified at build time.

## HTTP API

- `GET /chatty/capabilities` — authenticated Chatty protocol and installed engines.
- `POST /chatty/turn` — bounded inference-only JSON turn; native tools and MCP disabled.

Every route `runner/app.py` registers, and nothing else.
`runner/test_docs_surface.py` walks `app.routes` and fails both ways — a
registered route missing from this index or from its own `### METHOD /path`
section below, and a `METHOD /path` named here that the router does not serve —
so this list cannot drift from the code.

- `GET /health` — per-engine CLI availability.
- `POST /verify` — Codex credential probe.
- `POST /verify-claude` — Claude credential probe.
- `POST /verify-grok` — read-only Grok subscription credential probe.
- `POST /verify-kimi` — read-only Kimi subscription credential probe.
- `POST /refresh-claude` / `POST /refresh-codex` — one deliberate OAuth refresh, called only by the API's fenced refresh-spend service.
- `GET /skills/generate` / `POST /skills/generate` — readiness probe / structured skill draft.
- `GET /skills/assist` / `POST /skills/assist` — readiness probe / skill draft revision.
- `GET /projects/assist` / `POST /projects/assist` — readiness probe / project draft revision.
- `GET /exec` / `POST /exec` — readiness probe / one-shot prompt execution.

### `GET /health`

Returns what the image actually carries, probed once at import:

```json
{
  "status": "ok",
  "required_engines": ["codex", "claude", "grok", "kimi"],
  "engines": {
    "codex": {
      "available": true,
      "binary": "/usr/local/bin/codex",
      "version": "0.180.0",
      "expected_version": "0.180.0",
      "version_matches": true,
      "detail": "ready"
    },
    "claude": {
      "available": true,
      "binary": "/usr/local/bin/claude",
      "version": "2.1.358",
      "expected_version": "2.1.358",
      "version_matches": true,
      "detail": "ready"
    },
    "grok": {
      "available": true,
      "binary": "/usr/local/bin/grok",
      "version": "1.0.116",
      "expected_version": "1.0.116",
      "version_matches": true,
      "detail": "ready"
    },
    "kimi": {
      "available": true,
      "binary": "/usr/local/bin/kimi",
      "version": "2.11.0",
      "expected_version": "2.11.0",
      "version_matches": true,
      "detail": "ready"
    }
  },
  "problems": []
}
```

`available` means the binary resolved *and* answered `--version`, not that a file with that name exists. `status` is `degraded` and `problems` lists the reasons when a required engine is missing or reports a version other than the one the image was built with — but a bundled image never reaches that state through `/health`, because it refuses to start at all (see `RUNNER_REQUIRED_ENGINES`).

Use these flags in the admin dashboard to decide which verification buttons to show.

### `POST /verify`

Request body:

```json
{
  "auth_json": {
    "auth_mode": "chatgpt",
    "tokens": { "access_token": "sk-..." }
  },
  "timeout_seconds": 8.0
}
```

Fields:
- `auth_json` (required object) — written to `~/.codex/auth.json` for the probe and resolved exactly like native Codex. Explicit `auth_mode:"apikey"` requires top-level `OPENAI_API_KEY`; explicit `chatgpt` / `chatgptAuthTokens` requires `tokens.access_token`. With no mode, native inference selects personal-access-token/Bedrock first (unsupported here), then a present top-level `OPENAI_API_KEY`, otherwise ChatGPT tokens. The API normalizes legacy `tokens.openai_api_key` / `auths.api.openai.com.token` inputs into one native mode before calling the runner.
- `timeout_seconds` (optional float) — probe timeout in seconds; defaults to 8.0 when omitted.
- `RUNNER_CODEX_PROBE_MODEL` (environment; `AUTH_RUNNER_CODEX_PROBE_MODEL` in `.env`) — model used for the Codex “Reply Banana” probe; defaults to `gpt-6-astra`.

Example:

```bash
curl -s http://codex-auth-runner:8080/verify \
  -H "Content-Type: application/json" \
  -H "X-Runner-Auth: $RUNNER_SHARED_SECRET" \
  -d '{ "auth_json": { "tokens": { "access_token": "sk-..." } } }'
```

Response (success):

```json
{
  "status": "ok",
  "latency_ms": 123,
  "reachable": true,
  "codex_version": "0.101.0"
}
```

Response (failure):

```json
{
  "status": "fail",
  "latency_ms": 123,
  "reachable": true,
  "codex_version": "0.101.0",
  "reason": "probe failed"
}
```

Error responses:
- HTTP 400: invalid input/auth payload (for example missing usable token).
- HTTP 504: probe timeout (`"probe timeout"`).
- HTTP 500: write/probe runtime errors (`detail` contains the exception text).

If the probe updates `~/.codex/auth.json` (for example by refreshing tokens), the response also includes:

```json
{
  "updated_auth": { "...": "..." }
}
```

Behavior details:
- Uses a temporary `$HOME` and writes `~/.codex/auth.json` with mode 0600 for each probe.
- The temporary `$HOME` is created under `RUNNER_HOME_PARENT` (the bundled image defaults this to `/dev/shm`), and the runner also points `TMPDIR`/`TMP`/`TEMP` at a writable subdirectory inside that home.
- Credential selection matches native Codex: explicit `auth_mode` wins; otherwise a present top-level `OPENAI_API_KEY` wins over `tokens.access_token`. Unsupported/unknown modes and a missing credential for the selected mode fail with HTTP 400. The runner does not reinterpret `auths` or `tokens.openai_api_key` as native credentials.
- Runs `/usr/local/bin/codex exec --model "${RUNNER_CODEX_PROBE_MODEL:-gpt-6-astra}" -s read-only --skip-git-repo-check "Reply Banana if this works."`.
- Sets `CODEX_SYNC_BASE_URL` from the container env (default `http://api` when unset), plus `CODEX_SYNC_OPTIONAL=1` and `CODEX_SYNC_BAKED=0`.
- `status` is `ok` only when the command exits 0 and stdout contains `banana` (case-insensitive); otherwise `status` is `fail` and `reason` includes trimmed stderr/stdout (up to 400 chars).
- `codex_version` is taken from `/usr/local/bin/codex --version` (last whitespace-separated token), or `"unknown"` when the version call fails.
- The temp `$HOME` directory is always removed after the probe.

### `POST /verify-grok`

Accepts `auth_json` with a selected modern OIDC `grok_auth` scope and optional
`timeout_seconds`. Calls the fixed subscription endpoint
`https://cli-chat-proxy.grok.com/v1/user?include=subscription` without redirects.
Returns `status`, `reachable`, `definitive`, `grok_version`, and allowlisted
`provider_metadata`. It neither invokes generation nor refreshes OAuth.
Legacy web-login and xAI API-key payloads are rejected. Access tokens need at
least 300 seconds remaining. Canonical refresh tokens never enter a runner home.

Grok `/exec` uses `--prompt-file`, JSON output, an isolated `GROK_HOME`, and
`--no-leader`. It accepts model and system prompt; sampling, output caps,
stop sequences, tools, and images are unsupported, and with `"stream": true`
only `ping` lines come before the result. The token must last for the
execution timeout plus the native 300-second refresh buffer.
Native `text` / `stopReason` / `usage` are parsed explicitly: cache input buckets
are included in OpenAI input counts; missing or incomplete usage remains unknown.
No native rewrite is returned as `updated_auth`.

### `POST /verify-claude`

Claude credential probe. API-key credentials use a small Anthropic
`/v1/messages` call directly. Claude Code OAuth credentials (`claudeAiOauth` /
`sk-ant-oat...`) are validated by writing the native
`~/.claude/.credentials.json` shape into a temporary HOME and running a lightweight
Claude CLI print probe, because those tokens are not public Anthropic API keys.

Request body:

```json
{
  "auth_json": {
    "auths": { "api.anthropic.com": { "token": "sk-ant-..." } }
  },
  "timeout_seconds": 8.0
}
```

Fields:
- `auth_json` (required object) — credential precedence is native `claudeAiOauth.accessToken`, then top-level `api_key` / `anthropic_api_key` / `ANTHROPIC_API_KEY`, then the same aliases under `tokens`, then `auths["api.anthropic.com"].token`. A `sk-ant-oat...` bearer outside a non-empty native `claudeAiOauth` object is rejected instead of being misclassified as an API key.
- `timeout_seconds` (optional float) — probe timeout in seconds; defaults to 8.0 when omitted.

Example:

```bash
curl -s http://codex-auth-runner:8080/verify-claude \
  -H "Content-Type: application/json" \
  -H "X-Runner-Auth: $RUNNER_SHARED_SECRET" \
  -d '{ "auth_json": { "auths": { "api.anthropic.com": { "token": "sk-ant-..." } } } }'
```

Response (success):

```json
{
  "status": "ok",
  "latency_ms": 410,
  "reachable": true,
  "claude_version": "1.2.3"
}
```

Response (failure):

```json
{
  "status": "fail",
  "latency_ms": 410,
  "reachable": true,
  "claude_version": "1.2.3",
  "reason": "HTTP 401: authentication_error"
}
```

Behavior details:
- API-key payloads are checked by listing `${ANTHROPIC_API_BASE}/v1/models?limit=1`:
  no model name to keep current, no tokens spent. A model list answers `ok`.
- Claude Code OAuth payloads create a temp `$HOME` under `RUNNER_HOME_PARENT`,
  project the canonical envelope onto the native `claudeAiOauth`-only
  `~/.claude/.credentials.json` shape, clear `ANTHROPIC_API_KEY`, and run
  `/usr/local/bin/claude --print <no-tools switches> -- "Reply Banana if this works."`.
- Runner readback compares against that same native projection. Orchestrator
  metadata such as `last_refresh` and derived `auths` entries therefore cannot
  masquerade as a Claude credential rotation.
- Claude's `OAuth session expired and could not be refreshed` failure is a
  definitive credential rejection. If Claude clears the temporary native file
  while returning that error, the API routes the host into canonical repair or
  interactive login instead of treating the empty file as an unsafe rotation.
- For the CLI, `status` is `ok` only when its response contains `banana`
  (case-insensitive), or when the CLI exits non-zero with a subscription usage
  limit ("You've hit your weekly limit · resets …", "usage limit
  reached|<epoch>"): the provider checks the limit only after authenticating
  the login, so a full account answers `ok`, `definitive: true`,
  `auth_limited: true`. Credential-rejection wording wins over limit wording.
  The Codex `/verify` probe treats "You’ve hit your usage limit" the same way.
- `claude_version` comes from `/usr/local/bin/claude --version`, or
  `"unavailable"` when the CLI is not installed.

### Engine routing on skill / project endpoints

The POST endpoints that generate content accept an optional `engine` field:

```json
{
  "auth_json": { "...": "..." },
  "engine": "claude",
  "slug": "deploy",
  "manifest": "# Deploy\n..."
}
```

When `engine: "claude"`, the runner:
1. Resolves the Anthropic credential as native `claudeAiOauth.accessToken` → top-level API-key aliases → `tokens` API-key aliases → `auths["api.anthropic.com"].token`; OAuth bearers in API-key fallback fields are rejected.
2. Creates a temp `$HOME` under `RUNNER_HOME_PARENT`, writes the auth JSON to
   `~/.claude/.credentials.json`, and exports `ANTHROPIC_API_KEY=<token>` only
   for genuine API-key credentials. Native Claude Code OAuth credentials run
   without `ANTHROPIC_API_KEY`.
3. Runs `/usr/local/bin/claude --print [--model MODEL] [--system-prompt SYS] <no-tools switches> -- PROMPT` (`runner/no_tools.py`; `docs/auth-runner.md` → *Inference only*).
4. Emits `claude_version` in the response instead of `codex_version`.

When `engine` is omitted or set to `"codex"`, the runner uses the Codex path.

### `GET /skills/generate`

Readiness probe for the skill draft path:

```json
{ "status": "ok" }
```

### `POST /skills/generate`

Draft a structured skill from a short prompt.

Request body:

```json
{
  "auth_json": { "tokens": { "access_token": "sk-..." } },
  "prompt": "Create a deploy skill focused on safe rollouts and rollback checks.",
  "timeout_seconds": 12.0
}
```

Fields:
- `auth_json` (required object) — same auth bootstrap used by `/verify`; must contain a usable token.
- `prompt` (required string) — natural-language request for the initial skill draft.
- `timeout_seconds` (optional float) — generation timeout in seconds; defaults to 12.0 when omitted.

Response (success):

```json
{
  "status": "ok",
  "latency_ms": 123,
  "reachable": true,
  "codex_version": "0.101.0",
  "slug": "deploy",
  "display_name": "Deploy",
  "description": "Helps operators roll out changes safely.",
  "tags": ["deploy", "rollout"],
  "what": "Use this skill to prepare, execute, and verify a rollout.",
  "when": "Use when shipping changes with user impact.",
  "steps": ["Check health", "Deploy", "Verify", "Roll back if needed"]
}
```

Behavior details:
- Uses the same temporary `$HOME` + `~/.codex/auth.json` flow as `/verify`.
- Runs `/usr/local/bin/codex exec` with a prompt that requires strict JSON output for the structured draft fields.
- Returns normalized draft fields only; persistence remains the API/admin app's job.

### `GET /skills/assist`

Readiness probe for the conversational skill refinement path:

```json
{ "status": "ok" }
```

### `POST /skills/assist`

Revise a structured skill draft from a conversation.

Request body:

```json
{
  "auth_json": { "tokens": { "access_token": "sk-..." } },
  "messages": [
    { "role": "user", "content": "Make this skill more incident-focused." }
  ],
  "skill": {
    "slug": "incident-response",
    "display_name": "Incident response",
    "description": "Guides responders through the first pass.",
    "tags": ["incident"],
    "what": "Use when production is degraded.",
    "when": "Use during active incidents.",
    "steps": ["Triage", "Contain", "Communicate"]
  },
  "mode": "edit",
  "slug_locked": true,
  "timeout_seconds": 12.0
}
```

Fields:
- `auth_json` (required object) — same auth bootstrap used by `/verify`; must contain a usable token.
- `messages` (required array) — ordered chat messages with `role` (`user` or `assistant`) and `content`.
- `skill` (required object) — current structured draft fields.
- `mode` (optional string) — `new` or `edit`; used for prompt guidance.
- `slug_locked` (optional boolean) — when true, the runner is told not to rename the slug.
- `timeout_seconds` (optional float) — assist timeout in seconds; defaults to 12.0 when omitted.

Response (success):

```json
{
  "status": "ok",
  "latency_ms": 123,
  "reachable": true,
  "codex_version": "0.101.0",
  "assistant_message": "Tightened the incident framing and made the steps more explicit.",
  "slug": "incident-response",
  "display_name": "Incident response",
  "description": "Guides responders through fast, structured incident handling.",
  "tags": ["incident", "ops"],
  "what": "Use this skill to coordinate the first response to an active incident.",
  "when": "Use when a service is degraded, down, or behaving dangerously.",
  "steps": ["Assess impact", "Stabilize", "Communicate", "Verify recovery"]
}
```

Behavior details:
- Uses the same temporary `$HOME` + `~/.codex/auth.json` flow as `/verify`.
- Runs `/usr/local/bin/codex exec` with the current draft, full conversation, and slug-lock guidance, and requires strict JSON output.
- Returns an `assistant_message` plus a complete updated draft; the API/admin app still validates, normalizes, and persists later via its own `/admin/skills/store` endpoint.

### `GET /projects/assist`

Readiness probe for the admin project draft endpoint:

```json
{ "status": "ok" }
```

### `POST /projects/assist`

Draft project metadata and roster suggestions from an existing project snapshot.

Request body:

```json
{
  "auth_json": { "tokens": { "access_token": "sk-..." } },
  "slug": "sipproxy",
  "project": {
    "slug": "sipproxy",
    "about": {
      "title": "",
      "name": "",
      "description": ""
    },
    "roster_markdown": "",
    "notes": [
      { "header": "Discovery", "body": "Proxying SIP traffic between edges and core." }
    ]
  },
  "timeout_seconds": 12.0
}
```

Fields:
- `auth_json` (required object) — same auth bootstrap used by `/verify`; must contain a usable token.
- `slug` (required string) — target project slug.
- `project` (required object) — current project snapshot from the admin/API service, including existing metadata and recent project context.
- `timeout_seconds` (optional float) — assist timeout in seconds; defaults to 8.0 when omitted.

Response (success):

```json
{
  "status": "ok",
  "latency_ms": 123,
  "reachable": true,
  "codex_version": "0.101.0",
  "assistant_message": "Filled the weak metadata from the current project context.",
  "title": "SIP Proxy",
  "name": "sipproxy",
  "description": "Tracks the shared rollout and operating context for the SIP proxy stack.",
  "roster_markdown": "- Service: SIP proxy\n- Keep handoff notes here."
}
```

Behavior details:
- Uses the same temporary `$HOME` + `~/.codex/auth.json` flow as `/verify`.
- Runs `/usr/local/bin/codex exec` with a strict JSON prompt that is explicitly limited to the provided project snapshot.
- Returns draft fields only; the admin API/UI remains responsible for deciding what to persist.

### `GET /exec`

Readiness probe for the one-shot prompt path:

```json
{ "status": "ok" }
```

### `POST /exec`

Run a single prompt through the engine CLI. This is the route the API uses to serve OpenAI/Anthropic-style completions from a host's stored credentials.

The Codex gateway path uses `codex exec --json`. It returns the last native agent
message and reports `finish_reason: "stop"` when an explicit successful turn
completion follows that message. Without completion or reply evidence, the
reason stays null. Failed, timed-out and unparseable executions do not report
a stop reason. Credential probes and drafting commands continue to accept
native plain-text output.

On successful Claude calls the runner forwards native token buckets, optional thinking tokens and the native stop reason. Missing counters stay null and incomplete usage sets `usage_known: false`. An SDK error or nonzero process exit returns `status: fail`, including a refusal the native CLI classifies as a failure.

Native credential probes and native skill and project draft calls also own their
process groups. A finished CLI or an expired deadline triggers cleanup of any
remaining group members before removal of the private home.

Each gateway call owns a process group. Timeout, client disconnect and cancellation send SIGTERM, allow two seconds of cleanup, then SIGKILL remaining group members. The private home is removed after process cleanup. A disconnect/cancellation reports HTTP 499 when a response can still be delivered; an execution deadline remains HTTP 504.

With `"stream": true` the answer is NDJSON: `ping`, `start` and `text` lines while Claude writes, then one `result` (the object below) or `error`. See `docs/auth-runner.md`.

Request body:

```json
{
  "auth_json": { "tokens": { "access_token": "sk-..." } },
  "prompt": "Summarize the rollout plan in one paragraph.",
  "engine": "codex",
  "model": "gpt-5.6-terra",
  "timeout_seconds": 30
}
```

Fields:
- `auth_json` (required object) — same auth bootstrap used by `/verify`; must contain a usable token for the selected engine.
- `prompt` (required string) — the prompt to execute.
- `images` (optional array) — attachments with `url` (http(s) or `data:` URL) and optional `detail`; materialized into the temp `$HOME` and passed to the CLI as image paths.
- `model` (optional string) — model passed to the CLI.
- `engine` (optional string) — `codex`, `claude`, or `grok`; defaults to `codex`.
- `system` (optional string) — system prompt; read only on the `claude` path.
- `max_tokens` (optional int) — read only on the `claude` path, and dropped there too because the Claude CLI has no such flag.
- `temperature`, `top_p`, `top_k`, `stop_sequences` (optional) — accepted for wire-format compatibility and passed to neither CLI.
- `timeout_seconds` (optional float) — exec timeout in seconds; defaults to 30.0 when omitted.

Response (success):

```json
{
  "status": "ok",
  "latency_ms": 1234,
  "reachable": true,
  "output": "The rollout proceeds in three stages..."
}
```

Response (failure):

```json
{
  "status": "fail",
  "latency_ms": 1234,
  "reachable": true,
  "output": "",
  "error": "codex exec failed"
}
```

Behavior details:
- Uses an isolated temporary `$HOME` per execution, writing an access-only native credential file for the selected engine. Execution never returns rewritten auth as a canonical candidate.
- Finite CLI calls accept at most 8 MiB across stdout and stderr combined. An overflow or invalid UTF-8 ends the process group, frees the private home and returns a fixed HTTP 502 diagnostic without partial text or a retry. Byte limits apply before UTF-8 decoding.
- The `claude` path runs with `--output-format json`; a 0-exit response that is not that JSON shape is reported as `status:"fail"` rather than being passed through as reply text, and an `is_error` result inside a 0-exit response is a failure too.
- The `claude` path also returns `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`.
- HTTP 504 on exec timeout (`"exec timeout"`); HTTP 500 on runner exceptions.

### `GET /chatty/capabilities`

Requires `X-Runner-Auth`. The engine list contains the available binaries. A healthy standard image returns
`{"protocol":1,"engines":["codex","claude","grok","kimi"]}`. An old runner
without this endpoint cannot enable Chatty.

### `POST /chatty/turn`

Requires `X-Runner-Auth`. Body: `protocol:1`, `engine`, `model`, `auth_json`,
`prompt` (at most 64,000 characters), and `timeout_seconds` (1–120).
Returns `{protocol:1,response:{kind:"answer"|"question"|"tool_call",...}}`.
Only the API executes product tools. Native CLI tools, MCP and subagents are
disabled; every call uses a clean temporary home and an allowlisted environment.
The existing auth preparers strip refresh credentials from runtime projections.
Two dedicated slots return 429 when busy. On success, timeout, disconnect or
cancellation, the runner terminates any remaining group members before removing
the private home. Output is bounded to 256 KiB.
Malformed JSON is 502 `chatty_invalid_output`; native errors do not expose stderr.
This is completed-step transport, not provider token streaming.

### `POST /refresh-claude` / `POST /refresh-codex`

The only runner endpoints that spend a refresh token. Body: `auth_json`
(the canonical Claude or Codex payload, refresh token included) and optional
`timeout_seconds` (default 15). They write no `$HOME`, run no CLI and send
exactly one request to the provider token endpoint, shaped like the pinned CLI's
own (Claude Code 2.1.358: `https://platform.claude.com/v1/oauth/token`, its
client id, the stored `scopes`; Codex 0.180.0: `https://auth.openai.com/oauth/token`,
client id `app_EMoamEEZ73f0CkXaXp7hrann`; the runner adds scope `openid profile email`,
which the CLI does not send, and leaves out its diagnostic `refresh_reason`), with
redirects disabled. `runner/oauth_refresh.py` records why: neither CLI can be held
to one send (Claude Code retries an `invalid_scope` refresh with the same token)
and a CLI run reports failures only as free text, while the API's spend fence
must know whether the token was consumed. `test_oauth_refresh.py` fails when a
Dockerfile CLI pin moves without the recorded request shape being re-checked.

Returns `status` (`ok` only for `refreshed`), `outcome`
(`refreshed` | `invalid_grant` | `rotated_elsewhere` | `unavailable`),
`consumed` (`true`: the submitted token is spent; `false`: provably not;
`null`: unknown — never send it again), `definitive`, `reachable`, `latency_ms`,
optional `provider_status`, a sanitized OAuth `error_code`, our own `reason`
(never a provider body), and on `refreshed` the `updated_auth`: the submitted
payload with the rotated tokens merged in and a new `last_refresh`. Classification:
an explicit reuse code (`refresh_token_reused`) or reuse wording in an
`invalid_grant` is `rotated_elsewhere`; other `invalid_grant` (and Codex
`refresh_token_expired` / `refresh_token_invalidated`) is `invalid_grant` —
Anthropic answers a bare `invalid_grant` for both a revoked family and a reused
token. A connection that never opened, HTTP 429, and a 4xx with the codes
`invalid_scope`, `invalid_client`, `unauthorized_client`, `invalid_request` are
`unavailable` with `consumed:false`; a timeout after sending, any 5xx (including
`server_error` / `temporarily_unavailable`, since the provider may fail after
rotating the grant), an unrecognized error, or an unreadable 200 is
`unavailable` with `consumed` `null` (or `true` for the 200). A payload without
refresh material, an API key, or a foreign Claude OAuth client is HTTP 400
before anything is sent.

### `POST /verify-kimi`

Same request shape as `/verify-grok`: `auth_json` and optional `timeout_seconds`.
Accepts the canonical `kimi_code` token envelope, a 32-hex `device_id`, and
`base_url` selecting the official `.com` or `.ai` subscription endpoint.
Checks at least 300 seconds of access-token lifetime and calls `GET {base_url}/usages`
with the bearer, without redirects. HTTP 401/403 are definitive failures;
network errors and malformed metadata are not. Returns `status`, `reachable`,
`definitive`, `auth_readback: "unchanged"`, `kimi_version`, `latency_ms`, and an
optional sanitized `reason`. Never refreshes or returns `updated_auth`.

Kimi exec uses a fresh 0700 home for every request; credentials and device ID
are 0600. Refresh tokens are empty and expiry fields are zero in the native
projection, preventing native refresh. A canonical token must outlive the
request timeout plus 300 seconds. Only allowlisted locale/certificate environment
values survive; telemetry and updates are disabled. Homes are removed after
success, failure, timeout or cancellation. `system` uses a private agent profile (and `SYSTEM.md`); the profile explicitly sets `tools: []`.
The prompt goes through a private 0600 file (`-p --file`), never the command line.
The runner rejects images, sampling, stop sequences and output caps before launch.
`stream-json` 2.11.0 exposes assistant text but no usage or stop reason; output
therefore carries `usage_known: false`, `finish_reason: null` and
`native_stop_reason: null`. Tool-call output is rejected on this inference surface.

Kimi 2.11.0 rejects `-p` together with `--auto`; the runner omits that flag because print mode already uses auto permissions.

For non-default subscription environments (including `.ai`), native Kimi 2.11.0
requires a scoped OAuth slot: `oauth/kimi-code-env-<digest>`, where `digest` is
the first 16 hex characters of SHA-256 of compact JSON `{oauthHost,baseUrl}`
in that order. The runner retains `credentials/kimi-code.json` and writes an
identical access-only scoped alias; config references that slot and OAuth host.
Neither file contains a spendable refresh token.

## Login mode (`auth-login` sidecar)

The same image started with the argument `login` runs `login_app.py`
(`uvicorn login_app:app` on port 8080) instead of the runner: the console's
provider sign-in, which drives `claude auth login` and `codex login
--device-auth` in a throwaway home per attempt. Routes, isolation,
environment (`LOGIN_SHARED_SECRET`, `LOGIN_HOME_PARENT`,
`LOGIN_MAX_ATTEMPTS`, `LOGIN_USER_DEADLINE_SECONDS`,
`LOGIN_RETENTION_SECONDS`, `LOGIN_PROMPT_DEADLINE_SECONDS`) and fixtures are
in `docs/auth-runner.md`, *Auth-login sidecar*. Tests:
`pytest test_login_adapters.py`.
