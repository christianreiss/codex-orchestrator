# Auth Runner (Sidecar) Behavior

The auth runner is a FastAPI sidecar (`auth-runner` in `docker-compose.yml`) that sanity-checks auth payloads, generates short skill/memory summaries, drafts new skill manifests, revises skill and project drafts from a conversation, and executes one-shot prompts by running `/usr/local/bin/codex` (or the selected Claude, Grok or Kimi CLI) in an isolated temp `$HOME`.

The runner image pins Codex CLI 0.180.0, Claude Code 2.1.358, Grok Build 1.0.116
and Kimi Code 2.11.0 (`runner/Dockerfile`), matching the fleet catalog. These image
pins do not change host minimum-version policy. The runner pins
`-c approval_policy="never"` for Codex (see the probe step). A model the pinned CLI
cannot serve fails even while `/health` and the gateway's `/v1/models` succeed, so
a CLI update requires rebuilding and recreating the `auth-runner` service;
restarting the API alone does not update its CLI. Failed `/exec` calls retain the last 500 characters of
the native diagnostic so the provider error survives a long CLI banner.

## HTTP surface (runner container)

- `GET /chatty/capabilities` — authenticated Chatty protocol and installed engines.
- `POST /chatty/turn` — bounded inference-only JSON turn; native tools and MCP disabled.

This is every route `runner/app.py` registers. `runner/test_docs_surface.py`
walks `app.routes` and fails when a registered `METHOD /path` is missing from
the list below, and when the list names a route the runner does not serve, so a
new route has to be documented here before it can ship.

- `GET /health` returns `status` (`ok` / `degraded`), `required_engines`, a `problems` list, and per-engine `available`, `binary`, `version`, `expected_version`, and `version_matches`. `available` means the binary resolved *and* answered `--version`; it is not a `which` lookup. Used by Docker health checks and by the API's runner health probe (at boot and on setup's "Check again"), which records `runner_health[_<engine>]` and reads each engine's entry on its own rather than the top-level `status` — one drifted CLI must not mark another engine dead.
- `POST /verify` validates Codex credentials. Body: `auth_json` (required object) and `timeout_seconds` (optional float).
- `POST /verify-kimi` validates canonical Kimi subscription credentials with access-only `GET {base_url}/usages`, without redirects or OAuth refresh; the access-only projection includes the canonical numeric expiry for the runner lifetime check. The refresh grant stays on the API. This route returns `kimi_version` and `auth_readback: "unchanged"`. Never returns `updated_auth`.
- `POST /verify-grok` validates modern Grok subscription OIDC through the fixed read-only user metadata endpoint, without native execution or OAuth refresh. Same request body as `/verify`; returns `grok_version` and allowlisted provider metadata. Legacy web-login and metered API-key auth are rejected.
- `POST /verify-claude` validates Claude credentials. Same body as `/verify`. Native Claude Code OAuth/account-login payloads use the Claude CLI; genuine Anthropic API keys are checked by listing the models (`/v1/models`), which needs no model name and spends no tokens.
- `POST /refresh-claude` and `POST /refresh-codex` spend a Claude or Codex refresh token exactly once, through the provider token endpoint the pinned CLI uses, and return the rotated payload as `updated_auth` with `outcome` (`refreshed` | `invalid_grant` | `rotated_elsewhere` | `unavailable`) and `consumed` (`true` | `false` | `null`). Body: `auth_json` (required object, refresh token included) and `timeout_seconds` (optional float, default 15). Only the API's fenced refresh-spend service (`api/src/services/account-refresh-spend.ts`) calls them; see `runner/README.md` and docs/interface-api.md → Account switch safety.
- `POST /skills/generate` generates a structured skill draft. Body: `auth_json` (required object), `prompt` (required string), optional `slug_hint`, optional `engine`, and optional `timeout_seconds`.
- `POST /skills/assist` revises a structured skill draft from a conversation. Body: `auth_json` (required object), `messages` (required array), `skill` (required object), optional `mode`, optional `slug_locked`, optional `engine`, and optional `timeout_seconds`.
- `POST /projects/assist` revises a project roster draft. Body: `auth_json` (required object), `slug` (required string), `project` (required object), optional `engine`, and optional `timeout_seconds`.
- Codex gateway execution uses `codex exec --json`. The runner reports a Chat
  Completions `stop` only when the CLI has supplied an agent reply and completed
  the turn. Missing evidence leaves the reason null.
- `POST /exec` runs one prompt through the engine CLI. Body: `auth_json` (required object) and `prompt` (required string), plus optional `prompt_parts` (Claude: `prompt` cut at its turns, below), `images[]` (`url`, optional `detail`), `model`, `engine` (`codex` | `claude` | `grok` | `kimi`, default `codex`), `max_tokens`, `temperature`, `top_p`, `top_k`, `stop_sequences`, `system`, `effort` (one lower-case word: `claude --effort`, Codex `model_reasoning_effort`, `grok --reasoning-effort`; 400 on Kimi, and the API sends only a level the model has), `timeout_seconds` (default `30`), `stream` (below), `web_search` (Claude and Codex, below), and `builtin_tools` (`false` on a gateway tool turn; only logged as `tool_turn`, since no turn has built-in tools: [Inference only](#inference-only-no-tools)). The compatibility APIs send `AUTH_RUNNER_EXEC_TIMEOUT` (default `600` seconds); credential probes retain the independent `AUTH_RUNNER_TIMEOUT` default of `8` seconds. The runner still accepts `temperature`, `top_p`, `top_k` and `stop_sequences` on the wire, but **the API no longer sends them**: `api/src/services/transport-capabilities.ts` marks them `unsupported` for the CLI transport and both compat adapters refuse such a request with `400 unsupported_generation_control` before dispatch, rather than forwarding a control the CLI drops. `system` is forwarded on the `claude` and `grok` paths. Grok rejects sampling, stop sequences, output caps, and images (streams are synthesized by the gateway, client tools run through the gateway tool protocol, `docs/interface-api.md`). Grok native JSON `text`, `stopReason`, and optional `usage` are parsed explicitly, with absent or incomplete usage reported as unknown. Claude gets `images[]` as base64 image blocks of one `--input-format stream-json` message on stdin, so it needs no file tool to see them. A prompt that starts with `/` (after leading whitespace) goes the same way: Claude Code 2.1.337 otherwise reads it as one of its own commands even with `--print`: it answers `/context` or `/compact` itself and replaces `/review` with its own prompt. `--disable-slash-commands` does not help, since the built-in commands are still answered locally. That message carries `client_composed: true`, so the CLI sends its text as written; other prompts keep the command line or plain stdin. `max_tokens` is forwarded but labelled `accepted-unenforceable` — Anthropic's Messages API requires the field on every request, so refusing it would break the official SDK against this surface; nothing reports a `max_tokens` stop reason on this transport as a result.
  Every exec logs one line (`exec engine=… model=… effort=… tool_turn=… parts=… outcome=exit|cancelled|timeout|error elapsed_ms=… rc=…`, for Claude also the CLI's `duration_ms`, `duration_api_ms`, `ttft_ms`, `num_turns`, `stop_reason`, `is_error` and the token counts `input`, `cache_read`, `cache_write`, `output`), never prompt or answer. Claude runs with `--debug-file` in the exec HOME; when a run fails, is cancelled, times out or takes 60 s or more, the runner also logs the CLI's API trace from that file as `exec trace …` lines (first byte, request ids, stream stalls, retries, API errors; at most 40 lines of 240 characters, other lines never leave the HOME). The API side names the network cause and the elapsed time of a failed runner fetch (`Runner request failed: fetch failed (ECONNRESET) after 1204 ms`). Its only deadline is `AUTH_RUNNER_EXEC_TIMEOUT`; the 300-second header timeout of Node's `fetch` is off for these calls (`RUNNER_FETCH`), because the runner answers only when the CLI is done.
  With `stream: true` the answer is NDJSON (`application/x-ndjson`, `ExecStream`), always with status 200: `{"type":"ping"}` after 5 s without an event; for a Claude turn without web search and stop markers `{"type":"start", input_tokens, cache_creation_input_tokens, cache_read_input_tokens}` when the provider begins to answer and `{"type":"text","text":…}` while the CLI writes; and one last line, `{"type":"result","result":{…}}` with the object a plain exec answers with or `{"type":"error","status":…,"detail":…}` with the status and detail of its HTTP error. `claude_stream.TextStream` reads the text from the CLI's partial events: only answer text, blocks joined as in the finished answer, nothing else of the CLI's output. When the CLI starts its answer anew after text is out (its silent retry of a broken provider connection), the run is stopped and fails; the finished answer must begin with the streamed text, or the run fails too. A run the CLI resumes at the output limit answers with the whole text. These runs may write 32 MiB, because every delta comes in an envelope of some 260 bytes. The exec line then carries `first_text_ms`. Closing the connection stops the run as for a plain exec.

  A conversation goes to Claude with `prompt_parts`: one content block per turn of a single `--input-format stream-json` message, so a follow-up request reads the turns it repeats from the provider's prompt cache. As one growing text nothing was ever read back (checked 2026-12-29 on the real API with Claude Code 2.1.358, Opus 5.6 and Haiku 5.5: 0 against 20,542 of 20,930 tokens on the second turn). The runner sets no cache marker of its own: the CLI already sends three of the four a request may carry, and the blocks alone are enough. Parts that do not join to exactly `prompt` are ignored; the API sends none for a single turn (`promptParts` in `runner-prompt.ts`). `cache_read` in the exec line shows whether it works.

  No CLI may hold a finished answer back: Claude runs with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and Codex with `analytics.enabled=false`, because both wait for their telemetry when they end (Claude Code 2.1.358 about half a second; Codex 0.180.0 ten seconds when it cannot be delivered, measured without a network).

  Every Claude process the runner starts sets `ENABLE_CLAUDEAI_MCP_SERVERS=false`, and runs with `--strict-mcp-config` and an empty `--mcp-config`, so the subscription account's claude.ai connectors (its own MCP servers) never load. The gateway exec reads `--output-format json --verbose` (with images `stream-json`): its answer is every text block the model wrote after the last tool result, because the result's own `result` field holds only the last content block's text. A tool turn may carry `stop_texts` (the gateway's result-tag openings, at most 8): Claude then runs with `--output-format stream-json --verbose --include-partial-messages`, the runner watches the answer text as it streams (`claude_stream.StopWatch`) and stops the CLI at the first stop text, answering with the text before it, `native_stop_reason: stop_sequence` and unknown usage; the exec line then reads `outcome=stopped`, and every streamed exec logs `answer_chars` (how much answer text existed when it ended). With `call_tags` ([opening, closing] pairs, at most 8) the answer also ends after the last call of a batch: once a call has closed, anything but whitespace or another call's opening (prose, a new content block) stops the run, and the answer ends with that closing tag. `end_texts` (at most 8) end the answer right after the first one (the gateway sends Claude's native `</invoke>`). `quoted_tags` ([opening, closing] pairs, at most 8; the gateway sends its own call tag) mark calls whose content is the call's arguments: no stop text, end text or other call's closing inside an open one counts, because a tool argument (a file the model writes) may contain any of them. Other engines ignore `stop_texts`, `call_tags`, `end_texts` and `quoted_tags`. `--tools ""` removes only the built-in tools; without this, a tool turn could call the account owner's connectors natively.

  Finite native CLI runs (inference, auth probes, version checks and drafting) read stdout and stderr incrementally under one 8 MiB byte budget. Valid UTF-8 output at this limit is accepted. Excess output or malformed UTF-8 ends the owned process group. Generation and drafting reply with HTTP 502 and `native_output_limit_exceeded` or `native_output_invalid_utf8`. Partial provider text is discarded. These failures give no evidence of an invalid credential. Chatty keeps its separate 256 KiB bound.

  Every caller-controlled field is bounded: `prompt` ≤ 1,000,000 characters, `system` ≤ 1,000,000 (a gateway tool turn carries the client's tool catalog in it), `model` ≤ 200, `stop_sequences` ≤ 16 entries, `timeout_seconds` in `[1, 600]`, and `temperature`/`top_p`/`top_k`/`max_tokens` to their valid ranges. Image handling is bounded by `RUNNER_MAX_IMAGES`, `RUNNER_MAX_IMAGE_BYTES` and `RUNNER_MAX_IMAGE_TOTAL_BYTES` (see `runner/README.md`), the content must actually be a PNG/JPEG/GIF/WebP by magic bytes rather than by its declared MIME type, and remote downloads go through `runner/network_policy.py`: one DNS resolution, a socket opened to that exact approved address with the original `Host` header and TLS SNI, the connected peer re-verified before any bytes are written, only globally routable addresses permitted, no redirects, and `Accept-Encoding: identity` so the byte cap bounds real bytes rather than compressed ones.
- `RUNNER_SHARED_SECRET` is mandatory. Every POST — `/verify`, `/verify-claude`,
  `/refresh-claude`, `/refresh-codex`, `/skills/generate`,
  `/skills/assist`, `/projects/assist`, and `/exec` — requires
  `X-Runner-Auth` with an exact match; an unset runner secret fails closed with
  HTTP 500 and a wrong/missing request secret returns 401. The GET routes below
  and `GET /health` answer without the secret.
- `POST /verify` and `/verify-claude` probe responses include `status`,
  `latency_ms`, `reachable`, `definitive`, the engine version, and optional
  `reason`. Native CLI probes for Codex and Claude run from a refresh-stripped
  credential file (Codex: `tokens.refresh_token` blanked; Claude:
  `refreshToken` removed — see the engine paragraphs below), can therefore
  never rotate the shared grant, and always report
  `auth_readback:"unchanged"` with no `updated_auth`; direct API-key probes
  use `not_applicable`. `/exec` and the skills/memories/projects endpoints run
  from the same refresh-stripped HOMEs — no CLI endpoint ever holds
  spendable refresh material, and none returns `updated_auth`. The one
  deliberate exception is `/refresh-claude` / `/refresh-codex`, which runs no
  CLI and writes no HOME, and which only the API's fenced refresh-spend service
  calls. A gateway
  request that lands while the canonical access token is expired therefore
  fails fast instead of silently spending the fleet's rotating refresh token;
  hosts heal the canonical within ~30 s via their mid-session upload watchers.
  A failed result is definitive only
  when the output explicitly identifies credential rejection; provider
  outages, quota/model errors, timeouts, and generic CLI failures remain
  retryable. Anthropic `rate_limit_error` proves the key and returns `ok` with
  `auth_limited:true`. The same holds for an OAuth/CLI probe (Claude
  `/verify-claude` and Codex `/verify`) whose non-zero exit prints a
  subscription usage limit ("You've hit your weekly limit · resets …",
  "You’ve hit your usage limit", the older "usage limit reached|<epoch>"): the
  provider checks a limit only after it authenticated the login, so the result
  is `ok`, `definitive:true`, `auth_limited:true`. Full accounts are the normal
  case in a pool. Explicit credential-rejection wording wins over limit
  wording; a bare "rate limit" or an organisation's spend limit is not a proof.
- `GET /skills/generate`,
  `GET /skills/assist`, `GET /projects/assist`, and `GET /exec` each return
  `{"status": "ok"}` so API-side readiness probing can hit the same route used
  for the matching POST.
- `POST /skills/generate` success responses include: `status`, `latency_ms`, `reachable`, `codex_version`, the structured draft fields (`slug`, `display_name`, `description`, `tags`, `what`, `when`, `steps`), and optional `reason`.
- `POST /skills/assist` success responses include: `status`, `latency_ms`, `reachable`, `codex_version`, `assistant_message`, the structured draft fields (`slug`, `display_name`, `description`, `tags`, `what`, `when`, `steps`), and optional `reason`.
- `POST /projects/assist` success responses include: `status`, `latency_ms`, `reachable`, `codex_version`, `assistant_message`, the structured draft fields (`title`, `name`, `description`, `roster_markdown`), and optional `reason`.
- `POST /exec` responses include: `status`, `latency_ms`, `reachable`, `output`, and `error` on failure — never `updated_auth` (exec HOMEs are refresh-stripped, so there is no rotatable lineage to read back). The `claude` engine also reports `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`.
- `POST /exec` with `web_search` runs the turn with the CLI's own web search as its only tool. What each CLI can honor differs, and everything else is a 400 before any process starts (Grok and Kimi: always):

  | Option | Claude | Codex |
  | --- | --- | --- |
  | `allowed_domains` (1–64 bare domains) | yes | yes |
  | `blocked_domains` (not beside `allowed_domains`) | yes | no such setting |
  | `max_uses` (1–50) | yes | no such setting |
  | `user_location` (`country`, `region`, `city`, `timezone`) | no such input | yes |

  Both answer a success with `web_search: {protocol: 1, requests, content}`, also when nothing was searched. `content` lists `{type: "text", text}` and `{type: "web_search", id, query, results: [{url, title}]}` or `{…, error_code}` in transcript order; `requests` counts the entries with `results`. `images` may accompany the search. A failure returns only the terminal result text or stderr, never the transcript.
- Codex search turns replace `web_search="disabled"` with `web_search="live"` and pass the options as `tools.web_search={allowed_domains=[…],location={…}}`. Codex 0.180.0 offers most models its own `web.run` tool, which asks the provider's search endpoint with these options; its events carry the hits, and `queries` when the model batched several in one call. Older models (`gpt-5.5`) and ones the pinned CLI does not know get the provider's hosted `web_search`, whose events name the query only, so `results` is empty. Codex marks no search as failed: a failed one also has empty `results`. Pages the model opens or reads are left out.
- Claude search turns go through `runner/websearch.py`: `claude --print --tools WebSearch --allowedTools WebSearch --strict-mcp-config --setting-sources "" --no-session-persistence --max-turns <max_uses + 2, or 24> --output-format stream-json --verbose`, plus `--input-format stream-json` for images or a prompt that starts with `/` (the `client_composed` message above), with the private HOME as working directory and a `PreToolUse` hook (`python -I websearch.py hook <policy>`, counting calls under `flock`) that denies a `WebSearch` call past `max_uses` and replaces the model's domains with the request's. On a gateway tool turn (`stop_texts`, `call_tags`, `end_texts`, `quoted_tags`) it adds `--include-partial-messages` and stops at the markers like a plain turn: `output` is the answer before the stop, `content` the searches that ran before it plus that answer, and usage is unknown. Recorded CLI 2.1.332 runs live in `runner/fixtures/websearch/` (scrubbed `.stream.jsonl` plus the parsed `.exec.json` the API tests use; `runner/test_websearch.py` keeps both in step).
- Every engine-aware route reports `claude_version` instead of `codex_version` when the request selects `engine:"claude"`.
- CLI probe `status` is `ok` only when the command exits `0` and stdout contains
  `banana` (case-insensitive); otherwise it is `fail`. A non-zero CLI exit alone
  is not a credential verdict.
- Error responses: HTTP `400` when no usable token exists and HTTP `500` for
  runner exceptions. Native Codex and Claude probe timeouts are returned as a
  normal non-definitive `status:fail` result while the temporary home still
  exists, so refreshed credential bytes (or an explicit readback error) cannot
  be lost; an unexpected timeout outside that lifecycle may still be HTTP 504.
  API-side runner HTTP errors are always non-definitive infrastructure failures.

## Live gateway acceptance matrix

`api/scripts/verify-gateway-matrix.ts` is an opt-in acceptance test against real
providers. It starts the production gateway routes on loopback, uses real key
issuance/resolution and DB-backed routing in a dedicated MySQL database, and
forwards generation to a separately started runner. It never changes production
routing or writes provider credentials to its test database.

Supply a JSON object on stdin with `snapshots.codex`, `snapshots.claude`,
`snapshots.grok` and `snapshots.kimi` containing enabled, verified canonical
access snapshots. All refresh-token fields must be empty or absent. Grok and Kimi
snapshots must come from the existing central owner and remain valid for the
runner timeout plus its refresh buffer; the test must not create another refresher.

From `api/`, with that snapshot pipe already connected to stdin:

```sh
GATEWAY_MATRIX_LIVE=1 \
TEST_DATABASE_URL='mysql://matrix:matrix-test-only@127.0.0.1:3307/gateway_matrix' \
GATEWAY_MATRIX_RUNNER_URL='http://127.0.0.1:8081' \
GATEWAY_MATRIX_RUNNER_SECRET='matrix-test-only' \
GATEWAY_MATRIX_RUNNER_IMAGE='<tested image digest>' \
GATEWAY_MATRIX_REPORT='/tmp/gateway-matrix.json' \
./node_modules/.bin/tsx scripts/verify-gateway-matrix.ts
```

The verifier permits only loopback endpoints and a `gateway_matrix` database
name (optionally suffixed with `_name`). It runs the normal idempotent migration
runner, creates temporary gateway keys and deletes them on exit. Credentials
stay in process memory and the runner's disposable native homes. The JSON
report contains no auth payloads or API keys.

Each of the sixteen surface/backend combinations exercises every generation
endpoint, with and without `stream: true`, with an assigned key while the endpoint
default deliberately names another engine. Unassigned keys also exercise all sixteen
endpoint-default combinations. Fresh arithmetic challenges verify answer content;
a recording HTTP relay verifies the actual runner engine, model, matching
credential snapshot and successful execution. Catalog/list/retrieve, namespace
rejection, native-model fallback, backend master switches, token estimation and
documented unsupported operations are checked separately. Every backend must
stream on every generation endpoint, `/responses` included. The relay also checks
that the runner hands text on while the CLI writes it for plain Messages and Chat
Completions streams on a Claude backend, and for no other turn
([Exposed API routing](interface-api.md#exposed-api-routing-any-to-any)). Embeddings
remain an explicit error contract, not a claimed capability. Exit status is nonzero
on any failed check.

## Grok credential ownership

Grok uses centralized refresh ownership. The runner receives only the selected
access-token projection, removes refresh material again defensively, and puts it
in an isolated `GROK_HOME/auth.json` (the native reloader ignores a custom auth
path). It never inherits user auth/config overrides or an external token helper.
Execution requires token lifetime of its timeout plus 300 seconds; authoring uses
the maximum 600-second execution budget plus that buffer. Verification requires
300 seconds. Insufficient lifetime fails with a refresh-required error and never
attempts native refresh. Provider metadata probes cannot generate billed output.

## Gateway execution cancellation

Every generation route propagates client disconnect and API pre-close through
the adapter to the runner request. Adapter deadlines include the response body;
an aborted request cannot record a successful credential verification. The
runner's `/exec` path gives each CLI its own process group, sends SIGTERM on
timeout/disconnect/cancellation, allows two seconds, then uses SIGKILL for
remaining members. It removes the isolated home after cleanup. Cancellation
returns HTTP 499 when a response is possible; a deadline returns HTTP 504.
Verification probes retain their separate lifecycle below.

## Probe lifecycle (runner/codex.py)

1. Resolve the same credential native Codex will execute. Explicit `auth_mode:"apikey"` selects only top-level `OPENAI_API_KEY`; explicit `chatgpt` / `chatgptAuthTokens` selects only `tokens.access_token`. Without a mode, native inference selects personal-access-token/Bedrock first (unsupported by this runner), then a present top-level `OPENAI_API_KEY`, otherwise ChatGPT tokens. Unknown/unsupported modes or a missing selected credential return HTTP 400. Legacy nested/auths-only keys are normalized by the API to native `apikey` shape before this call, not reinterpreted by the runner.
2. Create a temp `$HOME` under `RUNNER_HOME_PARENT` (the bundled runner image sets this to `/dev/shm`), point `TMPDIR` / `TMP` / `TEMP` at a writable subdirectory inside that home, write `~/.codex/auth.json` with `tokens.refresh_token` **blanked to the empty string**, chmod 0600, and clean up the temp home after the probe. The key must stay present — codex's `TokenData` refuses to parse a ChatGPT token block without it (verified live: a deleted key makes codex send no auth header at all) — but an empty value leaves the probe nothing to spend, so it can never rotate the fleet's shared grant. A failed proactive refresh is non-fatal upstream: codex logs the error and proceeds on the still-valid access token.
3. Env for the probe: `CODEX_SYNC_BASE_URL` from runner env when set (otherwise `http://api`), plus `CODEX_SYNC_OPTIONAL=1`, `CODEX_SYNC_BAKED=0` and `CODEX_EXEC_SERVER_URL=none`.
4. Run `/usr/local/bin/codex exec -c approval_policy="never" <no-tools switches> --model <probe model> -s read-only --skip-git-repo-check -- "Reply Banana if this works."` with timeout `timeout_seconds` (or `8.0` when unset/falsey). The probe model comes from `RUNNER_CODEX_PROBE_MODEL` (default `gpt-6-astra`) and `--` keeps a prompt starting with `-` from being parsed as a flag. `approval_policy="never"` keeps the headless semantics Codex exec applied itself through 0.173 (0.174 runs exec with the configured policy and rejects every approval request it raises); the sandbox stays read-only. The probe passes no images; `/exec` builds its command with the same helper and inserts one `--image <file>` per image right after `--model`.
5. Report `auth_readback:"unchanged"` unconditionally: with the refresh token blanked, the CLI cannot rotate the credential, so any rewrite of the temp file carries no lineage and is never returned as `updated_auth`.
6. Compute `codex_version` from `/usr/local/bin/codex --version`; if that command fails, `codex_version` is `unknown`.

Claude OAuth verification mirrors that isolated-home lifecycle with
`~/.claude/.credentials.json` and the native Claude CLI, with one deliberate
difference: the probe home receives the credential **without**
`refreshToken`/`refreshTokenExpiresAt`. The canonical grant is shared with
every host's own Claude Code and Anthropic rotates the refresh token on every
refresh, so a probe-side refresh would race host-side native refreshes and a
replayed spent token gets the whole grant family revoked (the historical
daily fleet re-login). A probe therefore only proves the access token it was
given; the API never even requests a probe for a credential whose access token
has expired while its refresh token is still live — that state is served
as-is and heals when a host refreshes natively and re-uploads. Managed clx
sessions retain their 30-second foreground watcher, while on a persistent host the
per-user `cxx-agent` worker watches the same native digest every two seconds even
after a detached Claude daemon outlives its spawning wrapper. Other hosts run no
worker ([host runtime policy](host-runtime-policy.md)); such a
change is uploaded at the next wrapper run. It submits changes through
the normal guarded `clx auth-upload` path; no runner receives the refresh token.
Genuine API keys are checked by listing `/v1/models`: a valid key always may list
models, and no model name has to stay current. Only HTTP
401/`authentication_error` is a definitive failure, while permission and server
failures are not; `429 rate_limit_error` proves the key (`auth_limited`).
Claude credential selection is `claudeAiOauth.accessToken`, top-level API-key
aliases, nested `tokens` API-key aliases, then the derived `auths` entry.
`sk-ant-oat...` outside a non-empty native OAuth object is rejected.

## Skill summary lifecycle (runner/app.py)

1. Require `slug` and `manifest`; reject blank values with HTTP 400.
2. Reuse the same auth bootstrap path as `/verify`: require a usable token from `auth_json`, create a temp `$HOME`, write `~/.codex/auth.json`, and clean it up after the run.
3. Run `/usr/local/bin/codex exec` with a strict prompt that asks for exactly one short plain-text sentence describing what the skill is used for.
4. Sanitize the result into a single trimmed line (collapse whitespace, strip common bullet/quote wrappers, cap length) before returning it as `summary`.
5. `status` is `ok` only when the command exits `0` and a non-empty sanitized summary is produced; otherwise `status` is `fail` and `reason` includes trimmed stderr/stdout (up to 400 chars).

## Memory summary lifecycle (runner/app.py)

1. Require `memory_key` and `content`; reject blank values with HTTP 400.
2. Reuse the same auth bootstrap path as `/verify` and `/exec`: require a usable token from `auth_json`, create a temp `$HOME`, write `~/.codex/auth.json`, and clean it up after the run.
3. Run `/usr/local/bin/codex exec` with a strict prompt that asks for exactly one short plain-text sentence describing what the memory contains for admin/API summary display.
4. Sanitize the result into a single trimmed line (collapse whitespace, strip common bullet/quote wrappers, cap length) before returning it as `summary`.
5. `status` is `ok` only when the command exits `0` and a non-empty sanitized summary is produced; otherwise `status` is `fail` and `reason` includes trimmed stderr/stdout (up to 400 chars).

## Skill draft lifecycle (runner/assist.py)

1. Require a non-empty `prompt`; reject blank values with HTTP 400.
2. Reuse the same auth bootstrap path as `/verify` and `/exec`: require a usable token from `auth_json`, create a temp `$HOME`, write `~/.codex/auth.json`, and clean it up after the run.
3. Run `/usr/local/bin/codex exec` with a strict prompt that requests exactly one JSON object containing `slug`, `display_name`, `description`, `tags`, `what`, `when`, and `steps`.
4. Parse the returned JSON strictly, sanitize the individual fields, and fail the request when Codex returns malformed or incomplete output.
5. `status` is `ok` only when the command exits `0` and the structured draft parses cleanly; otherwise `status` is `fail` and `reason` starts with the parse error, followed by the end of stderr/stdout (up to 600 chars in all), where the CLI's actual error stands.

## Skill assist lifecycle (runner/assist.py)

1. Require a non-empty `messages` array and a `skill` object.
2. Reuse the same auth bootstrap path as `/verify` and `/exec`: require a usable token from `auth_json`, create a temp `$HOME`, write `~/.codex/auth.json`, and clean it up after the run.
3. Run `/usr/local/bin/codex exec` with a strict prompt that includes the current structured draft, the conversation history, and whether the slug is locked.
4. Parse the returned JSON strictly. Require `assistant_message`, `slug`, `display_name`, `description`, `tags`, `what`, `when`, and `steps`, then sanitize the individual fields.
5. `status` is `ok` only when the command exits `0` and the structured assist payload parses cleanly; otherwise `status` is `fail` and `reason` starts with the parse error, followed by the end of stderr/stdout (up to 600 chars in all), where the CLI's actual error stands.

## How the API uses it (`api/src/services/host-auth.ts` + `api/src/services/runner-client.ts`)

- Runner is enabled only when `AUTH_RUNNER_URL` is a non-empty string; otherwise the runner client is not created.
- API boot checks probe the runner's derived `/health` endpoint once for per-engine runner health (`runner_health[_<engine>]`), and setup's "Check again" probes it again; neither writes the credential-verdict telemetry. Credential verification itself sends one `POST` directly to `/verify` or `/verify-claude`; transport/parse/HTTP failures are non-definitive and report `reachable=false` only for an actual transport/provider-unreachable signal.
- Runner request payload includes only `auth_json` and `timeout_seconds`. When `AUTH_RUNNER_SHARED_SECRET` is set, the client also sends `X-Runner-Auth`. The API HTTP transport allows an additional bounded six-second response/readback grace beyond the native probe deadline; this lets a timed-out CLI return any rotated credential bytes safely instead of losing them at the transport boundary.
- Large payloads: Linux caps one command-line argument at 128 KiB, which a long conversation or a tool catalog passes easily. Above 96 KiB (`ARGV_SAFE_BYTES`) Claude gets its system prompt through `--system-prompt-file` and the transcript on stdin (no trailing prompt argument), and Codex reads the transcript from stdin (`codex exec … -- -`); both files are `0600` in the private exec HOME and go with it. Grok reads prompt (`--prompt-file`) and system prompt (`--system-prompt-file`) from such files at any size, and a Claude web search turn does the same through stdin and `--system-prompt-file`. Kimi reads its prompt from such a file (`-p --file`) and its system prompt from its agent file at any size.
- OpenAI-compatible `/exec` request payload includes `auth_json`, `prompt`, `images[]`, `model`, `engine`, `timeout_seconds`, and whichever of `max_tokens`, `temperature`, `top_p`, `system`, `effort`, and `stop_sequences` the caller supplied; the Anthropic-compatible adapter can additionally send `top_k`. When `model` is present the runner invokes `codex exec --model <id> ...`, and each image is materialized to a temp file then passed through as `--image <file>`.
- Project assist request payload includes `auth_json`, `slug`, `project`, and `timeout_seconds`. The API uses it for the admin-only project roster draft flow (`api/src/services/project-drafts.ts`).
- Skill draft request payload includes `auth_json`, `prompt`, optional `slug_hint`, and `timeout_seconds`. The API uses it only for the admin-only `POST /admin/skills/generate` draft flow; generated drafts are not persisted until the admin later calls `POST /admin/skills/store`.
- Skill assist request payload includes `auth_json`, `messages`, `skill`, optional `mode`, optional `slug_locked`, and `timeout_seconds`. The API uses it only for the admin-only `POST /admin/skills/assist` conversational draft flow; generated drafts are not persisted until the admin later calls `POST /admin/skills/store`.
- Every canonical-auth store path:
  - Every candidate that could update canonical auth requires a configured
    runner and a positive live verdict. With no runner, the request fails 503
    and no canonical pointer or served-host state changes.
  - Claude only: when a reachable runner returns a non-definitive failure, `verifyClaude` asks Anthropic's OAuth profile endpoint (`claude-identity.ts`, cached per token digest, no inference, no refresh) with the candidate's access token. A 200 turns the verdict into `ok`, `definitive:true`, `auth_limited:true`, `verified_by:"oauth_profile"` (the runner's text stays in `runner_reason`), so a full account or a retired probe model never blocks a login, upload, refresh spend or served re-verification. A 401/403 or an outage there leaves the runner verdict unchanged; an unreachable runner is never upgraded. Codex has no such quota-free check in this path.
  - If the runner is unreachable or returns a non-definitive failure without changing credentials, the update returns HTTP 503 `runner_unreachable` and canonical state is unchanged. The error carries `runner_reachable` and, when the runner gave one, `runner_reason` (at most 200 characters); a reachable runner's message says the check was inconclusive.
  - If a timeout/non-definitive probe changed the credential file, replacement bytes may be retained as a quarantined `pending` lineage before the request fails with the wrapper-recognized unsafe-refresh code `runner_updated_auth_invalid`. If a probe changed credentials before a definitive rejection, the replacement is retained as quarantined `failed` history and the same unsafe-refresh 503 is returned. Neither state advances `auth_canonical_heads`, appears in an `auth` response, or feeds a compatible API gateway. Missing, unreadable, malformed, older, wrong-engine, credential-kind-changing, or refresh-token-losing replacement bytes fail closed and mark an already-selected old lineage unsafe where applicable.
    When an upload probe for the selected credential lineage changes the file
    before any non-OK final verdict, the transaction also marks that exact head
    failed if it is still selected: the shared access/refresh credential may
    have been consumed and is never served while the replacement waits in
    quarantine. An unrelated login or a different head that wins the
    post-probe compare-and-swap remains available.
  - A definitive provider-auth rejection with unchanged credentials returns HTTP 422. Generic provider/CLI failures never become credential verdicts.
  - If runner `updated_auth` omits `last_refresh`, it inherits the upload generation for validation. A supplied stamp must be RFC3339 and same/newer, and the payload must retain usable engine credentials. When its digest changes canonical auth without advancing that stamp, persistence assigns a bounded timestamp at least 1 ms after the selected lineage; it fails closed if no later millisecond fits below `now+300s`.
  - A present `updated_auth` must be structurally runnable, same/newer than the
    submitted generation, retain its credential kind, and preserve an existing
    OAuth refresh token. In particular, an empty Claude `claudeAiOauth` block
    cannot be rescued by a derived `sk-ant-oat` `auths` entry. Violations fail
    the store closed; the pre-refresh candidate is never stamped verified after
    the runner reports a changed credential.
  - Codex candidates are canonicalized to exactly one native mode before live
    verification: `auth_mode:"chatgpt"` with `tokens`, or
    `auth_mode:"apikey"` with top-level `OPENAI_API_KEY`. The opposite/shadow
    credential is stripped. Claude candidates receive the same single-selected
    credential treatment. For Codex and Claude, only the native derived `auths`
    target is retained in the canonical body and `auth_entries`; unrelated
    targets are never sent fleet-wide. A verified row is distributable only
    when its stored body is already byte-for-byte equal to this projection and
    its complete fingerprint metadata matches. The background worker bypasses
    its normal TTL for verified rows that need normalization or metadata
    reissue, probes the projected bytes, and promotes only a fresh verified
    replacement.
- `POST /seed/auth/{token}`, `POST /admin/auth/upload`, and `/sync/bootstrap` inline `auth_candidate` call the same runner-validated store path as host `/auth`, so runner `updated_auth` can become canonical there too.
- **Background launch-gate verification (all four engines; Grok through the
  metadata-only `/verify-grok` probe).** The API starts an
  auth-verification worker when `AUTH_RUNNER_URL` is configured. It wakes on
  boot, whenever a canonical credential changes and whenever a re-check falls
  due (deadline-driven), and re-probes each engine's canonical payload on a **dynamic
  schedule**: the re-check interval equals the time the credential has been
  proven good, clamped between `AUTH_RUNNER_VERIFY_TTL_SECONDS` (default
  `900`, the minimum) and `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` (default
  `21600`) — a factor-2 ladder (15 m → 30 m → 1 h → … → 6 h). A successful
  gateway exec counts as proof for the account credential it ran with (the
  gateway leases one pool account per request) and advances the same clock (see the compat gateways), so probes only fire when the fleet is
  idle. Pending quarantine rows and attempts that end without a persisted
  verdict (runner outage) retry on the same ladder instead of every tick, and
  a credential whose access token has expired while its refresh token is live
  is never probed at all (see the refresh-spend note above). A nominally
  verified row that is not safely distributable is still repaired
  immediately.
  `/auth retrieve` and the `/sync/bootstrap` candidate-match path do not call the
  runner inline; they surface the latest stored `verification_state`
  (`verified` | `failed` | `unknown`) plus optional `verification_reason`:
  - `verified` — token chain proved live by the worker or a strict store path;
    served normally.
  - `failed` — runner reached the provider and the credentials do not work; the
    known-bad blob is withheld and the wrapper refuses launch with a re-login
    prompt instead of a raw 401 (Claude) / `refresh token already used` (Codex).
    A probe that rotates credentials before definitively rejecting them retains
    the replacement as quarantined failed history. A successful probe that
    returned unusable replacement bytes, or whose refreshed writeback failed,
    instead marks the old lineage failed because it may already have been
    consumed.
  - `unknown` — runner not configured or unreachable; the response preserves the
    legacy digest-derived status and the wrapper keeps its offline/cached
    behaviour (a runner outage never downgrades a payload to `failed`).
    All canonical-changing work is queued per engine inside the API process.
    Worker/store probes for the same canonical payload are additionally
    single-flighted (keyed by engine + payload id) so a fleet of checks cannot
    race the refresh-token rotation into spurious `failed` verdicts. A final
    canonical compare-and-swap runs after each probe. When the runner
    refreshes the token during a worker probe, the refreshed blob is persisted as a
    fresh canonical (rotation-safe) and picked up by the next retrieve. After a
    stale live probe reaches the runner, the worker also updates the engine-scoped
    runner telemetry (`runner_last_ok[_claude]` or `runner_last_fail[_claude]`),
    so the admin runner card can date the background credential check rather
    than only manual checks.
- Successful `store` responses always include `runner_applied`,
  `verification_state:"verified"`, and verified canonical `auth`. Quarantined
  pending/failed payloads are internal history and are never returned as auth.
- The auth-verification worker is timer-driven, not request-driven; wrapper
  startup does not wait for stale canonical auth to be re-probed.
- Recovery when `runner_state=fail`: there is no separate backoff; the next
  verification-worker pass or manual trigger probes again. `runner_state=fail`
  is a credential's verdict, not the runner's health: it never fails the setup
  `runner` check or `/readyz`, which read `runner_health`. Recovery failures are logged; they block new stores but do not
  invalidate a still-current verified head.
- Manual trigger `POST /admin/runner/run` forces one Codex verification pass and
  `POST /admin/runner/run-claude` one Claude pass. Both take **no request body
  fields**; a body carrying the retired `prompt` / `model` / `reasoning_effort` /
  `preview` / `timeout_seconds` keys is rejected with `422 validation_failed`
  rather than accepted and ignored.
  Both run the *same* `ensureServedVerification` pipeline as the background
  worker and the `/auth` store path (`forceLive`, TTL 0), so a token the runner
  refreshes during the check is normalized, structurally validated, promoted
  under a compare-and-swap against the canonical head, and encrypted — or
  quarantined when it cannot be used.
  The response carries `engine`, `verdict` (`verified` / `failed` / `unknown`),
  `applied` (canonical head replaced), `probed`, `canonical_digest_before`,
  `canonical_digest`, `canonical_last_refresh`, `payload_id`, `detail`, and —
  only when a live probe actually ran — `reachable` and `latency_ms`. An absent
  `reachable` means "not probed", not "unreachable". No credential bytes are
  ever returned.
  Claude Code OAuth/account-login payloads are checked with a native Claude CLI
  probe instead of treating the OAuth access token as a public Anthropic API key.
- Credential-verdict telemetry stored in `versions`: `runner_state`, `runner_last_ok`, `runner_last_fail`, `runner_last_check` (set only when a credential check produced a final provider verdict or gateway traffic proved the credential), plus the engine-suffixed equivalents. Runner health is the separate `runner_health[_<engine>]` (`ok|fail`, from `/health`). There is no boot-id or preflight marker.

## Network and IP notes

- Runner-originated requests can bypass host-IP rebinding when `AUTH_RUNNER_IP_BYPASS` is truthy (`1`, `true`, `yes`, `on`) and caller IP matches a CIDR in `AUTH_RUNNER_BYPASS_SUBNETS`; those requests are logged as `auth.runner_ip_bypass`.
- Code defaults: `AUTH_RUNNER_IP_BYPASS=0` and `AUTH_RUNNER_BYPASS_SUBNETS=''`. Compose/.env defaults keep bypass disabled unless explicitly enabled.
- Disabling runner (`AUTH_RUNNER_URL` empty/unset) reports
  `runner_enabled=false` in version snapshots. All host, admin, seed, and
  bootstrap stores return 503 without changing canonical auth until the runner
  is restored; existing verified heads remain readable.

## Configuration quick reference

Every `(runner container)` entry below is one env name the runner reads in `runner/app.py` or in the engine modules
(`claude.py`, `codex.py`, `assist.py`, `engines.py`, `engine_env.py`).
`runner/test_docs_env.py` derives those names from the `os.getenv` /
`os.environ.get` literals in those files and fails when this list misses one
or names one the runner does not read, so a renamed knob has to be documented
here before it can ship. The `(API)` entries are read by the API process
instead.

- `AUTH_RUNNER_URL` (API): runner endpoint URL used for readiness GET + verification POST. Code default: empty (disabled). Compose default: `http://auth-runner:8080/verify`.
- `AUTH_RUNNER_SKILL_SUMMARY_URL`, `AUTH_RUNNER_MEMORY_SUMMARY_URL`, and `AUTH_RUNNER_SKILL_GENERATE_URL` (API): historical overrides. No API code reads them; setting one changes nothing.
- Skill generate, skill assist, and project assist endpoints are derived from `AUTH_RUNNER_URL` by replacing `/verify` with `/skills/generate`, `/skills/assist`, and `/projects/assist`; the `/exec` endpoint is derived the same way. The summary endpoints are not derived at all, because the API never calls them.
- `AUTH_RUNNER_TIMEOUT` (API): native provider/CLI probe timeout passed to the verifier payload. The API verifier HTTP request adds a fixed six-second readback/response grace. Default probe timeout: `8` seconds.
- `AUTH_RUNNER_SHARED_SECRET` (API): when non-empty, API includes `X-Runner-Auth` in runner requests.
- `AUTH_RUNNER_VERIFY_TTL_SECONDS` (API): minimum probe interval for the background verifier's dynamic schedule. Default: `900` (15m). Within the window a prior `verified` or `failed` verdict is always trusted.
- `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` (API): ceiling for the dynamic probe schedule. Default: `21600` (6h). The re-check interval grows with how long the credential has been proven good; successful gateway traffic also counts as proof and advances `runner_last_check*` without a probe.
- `AUTH_RUNNER_IP_BYPASS` / `AUTH_RUNNER_BYPASS_SUBNETS` (API): controls runner CIDR IP-bypass behavior in host authentication.
- `CODEX_SYNC_BASE_URL` (runner container): used by runner probe process; fallback in runner code is `http://api`.
- `RUNNER_HOME_PARENT` (runner container): parent directory for isolated temp homes used by runner Codex calls. The bundled image sets this to `/dev/shm`, `docker-compose.yml` to `/runs`.
- `RUNNER_CODEX_PROBE_MODEL` (runner container): set as `AUTH_RUNNER_CODEX_PROBE_MODEL` in `.env`; model passed as `--model` to the Codex "Reply Banana" probe. Code default: `gpt-6-astra`; a value that is blank after trimming drops the flag and lets the CLI pick.
- `ANTHROPIC_API_BASE` (runner container): base URL of the API-key half of `POST /verify-claude`. Code default: `https://api.anthropic.com`, with trailing slashes stripped.
- `RUNNER_SHARED_SECRET` (runner container): validates incoming `X-Runner-Auth` for every POST — `/verify`, `/verify-claude`, `/refresh-claude`, `/refresh-codex`, `/skills/generate`, `/skills/assist`, `/projects/assist`, and `/exec`.

### `GET /chatty/capabilities`

Requires `X-Runner-Auth`. Returns `{protocol:1, engines:["codex","claude","grok"]}`
with only installed, available engines. An old runner does not enable Chatty.

### `POST /chatty/turn`

Requires `X-Runner-Auth`. Body: `protocol:1`, `engine`, `model`, `auth_json`,
`prompt` (at most 64,000 characters), and `timeout_seconds` (1–120).
Returns `{protocol:1,response:{kind:"answer"|"question"|"tool_call",...}}`.
Only the API executes product tools. Native CLI tools, MCP and subagents are
disabled ([Inference only](#inference-only-no-tools)); every call uses a clean temporary home and an allowlisted environment.
The existing auth preparers strip refresh credentials from runtime projections.
Two dedicated slots return 429 when busy. Timeout, disconnect and cancellation
terminate the process group and remove its home. Output is bounded to 256 KiB.
Malformed JSON is 502 `chatty_invalid_output`; native errors do not expose stderr.
This is completed-step transport, not provider token streaming.

## Inference only: no tools

A runner turn answers someone else's text while a leased subscription credential
lies in the CLI's home. So every turn (gateway, web search, drafts, Chatty,
credential probe) runs without built-in tools, and no CLI attaches a local file
because the text names it. `runner/no_tools.py` holds the switches:

| Engine | Switches | What the provider sees |
| --- | --- | --- |
| Codex | `-c features.<tool>=false` for shell, exec, images, apps, plugins, goals and agents, `web_search="disabled"`, empty `mcp_servers`, a model catalog without tools (`model_catalog_json`, written by the image build from the pinned CLI) and `CODEX_EXEC_SERVER_URL=none` (no execution environment) | no tools; a web search turn (`web_search="live"`) only the search: Codex's own `web.run`, or the hosted `web_search` for older and unknown models |
| Claude | `--tools ""`, `--strict-mcp-config` with an empty config, `--setting-sources ""`, a `Read` deny rule and `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` (no `@file` attachments) | no tools; a web search turn only `WebSearch` |
| Grok | `--tools todo_write` (Grok ignores an empty list) with `--disallowed-tools todo_write,search_tool,use_tool`, `--deny "*"` (also stops `@file` attachments), `--no-memory`, `--no-subagents`, `--disable-web-search`, and `GROK_TURN_SUMMARY=0` (no summary request after the answer) | no tools; Grok's own session-title request keeps its private function |
| Kimi | agent profile with `tools: []` plus a deny rule for `*` | no tools |

A prompt is someone else's text, so no CLI may read it as its own command
either. The gateway's chat and message APIs prefix every line with its role
(`user: …`), but `/v1/completions` passes its prompt as written, so a prompt
can start with `/`:

| Engine | A prompt that starts with `/` |
| --- | --- |
| Codex | `codex exec` sends it as written |
| Claude | one stream-json message with `client_composed: true` (`claude.stream_input`); without it Claude Code answers `/context` or `/compact` itself, also with `--disable-slash-commands` |
| Grok | `--verbatim` with the prompt inside Grok's own `<user_query>` wrapper (`grok.user_query`), which is what Grok makes of a plain prompt; without it Grok answers `/context` or `/status` itself and runs `/compact`, and `--verbatim` alone does not stop that |
| Kimi | `kimi -p` sends it as written |

A Grok turn makes one request besides the answer: the session title, which
Grok 1.0.116 asks for after the first prompt of every session. No switch stops
it (`features.title_refresh` covers only the later re-titling,
`models.session_summary` only picks its model), so the runner keeps it. The
one-line summary Grok writes after every answer for its dashboard is off.

Two limits. A Codex model newer than the pinned CLI has no entry in the catalog
file: its online description may still name a tool such as `apply_patch`, which
fails without an execution environment. And the credential probe runs without
that catalog, so a verdict never depends on it.

`python /app/probe_no_tools.py` proves this with the CLIs of the image, without
network or login: a local stand-in for the providers records every request and
answers with tool calls. Its web search cases also run one search against the
stand-in: the hits must arrive, the request's domains must replace the model's, a
call past `max_uses` must be denied, and a stop text after a search must cut the
answer. Its `command` cases (one per engine, plus Claude's web
search) also send a prompt that starts with `/context` and fail when it does not reach the provider as written, and
every Grok case fails when Grok no longer wraps a prompt as `grok.user_query`
does. Run it after every CLI pin change:

```bash
docker run --rm --network none --entrypoint python <runner image> /app/probe_no_tools.py
```

The image build itself fails when a new Codex pin refuses one of the switches.

## Container limits

`docker-compose.yml` confines `auth-runner` like the other containers: read-only
root, no capabilities, `no-new-privileges`, bounded log. Writable are only two
in-memory paths: `/tmp` (64 MB) and
`/runs` (1 GB, private to the runner user: the home of every run, removed when the run ends).
Both count against the memory limit. (Docker also leaves its default, unused
64 MB `/dev/shm`.)

| `.env` | Default | Meaning |
| --- | --- | --- |
| `AUTH_RUNNER_MEMORY` | `8g` | Memory of all parallel CLI runs together. One run takes roughly 150-400 MB; above the limit the kernel ends a run, and the caller gets an error. |
| `AUTH_RUNNER_CPUS` | `2` | CPUs for all runs together; one run needs about one second of CPU time. Docker refuses a value above the host's CPU count. |
| `RUNNER_MAX_IMAGES`, `RUNNER_MAX_IMAGE_BYTES`, `RUNNER_MAX_IMAGE_TOTAL_BYTES` | 8, 10 MB, 32 MB | Image limits of one `/exec` request. |

## Kimi execution isolation

Kimi Code 2.11.0 is installed from its versioned binary manifest with SHA-256
verification and exact version assertion for Linux amd64/arm64. The image
requires `codex,claude,grok,kimi` and records `RUNNER_KIMI_VERSION` for readiness.
Each request has a private `KIMI_CODE_HOME`, canonical `device_id`, provider/model
TOML blocks and an access-only `credentials/kimi-code.json` (empty refresh token,
zero expiry fields). Canonical expiry must exceed timeout plus 300 seconds.
Telemetry and auto-update are disabled, and `cloud_instructions = false` stops
the request for Moonshot's own main-agent instructions, which 2.11.0 makes by
default and waits up to 5 seconds for. The instructions a Kimi business workspace
publishes (`business_system_prompt`) have no such switch: Kimi still asks for
them, waits up to 5 seconds and applies them. Native tools are removed through
`--agent-file` with `tools: []`; `permission.rules` deny `*` alone does **not**
block Bash in `-p` mode. `system` is written to private `SYSTEM.md` and an explicit agent profile with `tools: []`. Kimi rejects images, sampling controls, stop
sequences and output caps. Its 2.11.0 stream-json supplies assistant/tool/meta
messages, no usage or stop reason: `usage_known: false`, `finish_reason: null`.
Private homes are removed on success, error, timeout and cancellation.

Kimi 2.11.0 rejects `-p` together with `--auto`; runner invocations never combine
`-p` with `--auto` or `--yolo`. Print mode already uses Never Ask permissions.

The API's OpenAI and Anthropic gateway adapters send `engine: "kimi"` to the
shared `/exec` endpoint, which dispatches to `kimi.build_command` and always
uses the tool-free agent profile. Clients cannot supply an agent file or CLI
flags. The prompt is written to a 0600 `prompt.txt` in the private home and passed
as `-p --file` (Kimi 2.11.0+), so a prompt may start with `-` and exceed the size
of one argument, and it is not on the command line. NUL input returns
`400 invalid_prompt` before auth access.
The gateway obtains a fresh access-only snapshot from the shared Kimi auth owner,
with timeout plus 300 seconds of validity, and includes the true expiry bound
for the runner's lifetime check. The runner writes expiry zero only in its
private CLI credential projection. No refresh token is sent to `/exec`.
Kimi usage/finish metadata stays unknown: OpenAI uses null usage and finish
reason; Anthropic uses required zero usage integers and a null stop reason.

For non-default subscription environments (including `.ai`), native Kimi 2.11.0
requires a scoped OAuth slot: `oauth/kimi-code-env-<digest>`, where `digest` is
the first 16 hex characters of SHA-256 of compact JSON `{oauthHost,baseUrl}`
in that order. The runner retains `credentials/kimi-code.json` and writes an
identical access-only scoped alias; config references that slot and OAuth host.
Neither file contains a spendable refresh token.

The runner image pins Kimi 2.11.0. Its CDN manifest (SHA-256 `691874f492fc10c3d49966d67987cbda75ff94bb2d97cb9346c4d924768a6614`) lists the linux-x64 binary SHA-256 `6c2beb8e2c9aa8f5e98e5d0aca1be6e760a489943ad859946ae5bb61939210f6` and linux-arm64 `1a404e7b5918590c03454d99b323cdffb8334752fef20bee955000f7dbf557e3`. With the runner's argv (`-p --file`, `--output-format stream-json`, `-m`, `--agent-file` with `tools: []`) Kimi emits `system.version`, the assistant message and `session.resume_hint` and sends no tools; `-p` with `--auto` is rejected. This was checked against a mock provider, not a real account. Host discovery and global recovery minimums are separate policies.

## Auth-login sidecar

`auth-login` is a second compose service built from the same `./runner`
image (same pinned Claude, Codex, Grok and Kimi CLIs) and started with
`command: ["login"]`, which `runner/entrypoint.sh` turns into
`uvicorn login_app:app`. It runs the vendors' own CLI login for the
console's "Sign in here" (see `docs/interface-api.md`, *Console provider
sign-in*) and never re-implements an OAuth flow.

Isolation: its own bridge network `auth_login`
(`AUTH_LOGIN_SUBNET`, default `172.31.250.0/24`, outside
`AUTH_RUNNER_BYPASS_SUBNETS`) shared only with `api`; no published port, no
`env_file` (it receives exactly its shared secret), `read_only` root, tmpfs
`/tmp` and `/logins` (0700, uid 65534), `cap_drop: ALL`,
`no-new-privileges`, `pids_limit: 512`, `mem_limit: 2g`, `cpus: 2`. Each
attempt gets a fresh 0700 home `/logins/login-<id>` with `HOME`,
`CLAUDE_CONFIG_DIR` / `CODEX_HOME` and `TMPDIR` inside it, and a child
environment built from an allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`,
`TERM=dumb`, `NO_COLOR=1`, `BROWSER=/bin/true`, plus the engine's config
directory and `DISABLE_AUTOUPDATER` for Claude). The CLI runs in its own
process group; finish, cancel, expiry and shutdown send SIGTERM then
SIGKILL to the group and remove the home. Startup removes every
`login-*` home a previous process left behind.

Commands (CLI pins from `runner/Dockerfile`):

- Claude 2.1.358: `claude auth login --claudeai [--email <hint>]`. It
  prints `https://claude.ai/oauth/authorize?z-…` and reads `code#state`
  from a non-TTY stdin line. A malformed line gets a complaint and the CLI
  keeps waiting (`input_problem`); a refused code exits 1
  (`code_rejected`). From 2.1.332 a finished browser sign-in whose login the
  CLI could not save also exits 1, with `Couldn't log in: Couldn't save your
  login. <reason>, then log in again.` (or `Couldn't confirm that your login
  was saved. …`) on stderr: the sidecar reports `save_failed` with the
  sanitized reason, and the API passes it on as a non-retryable
  `save_failed` failure. The
  credential is `.credentials.json`'s `claudeAiOauth`; the email, when
  present, comes from its `tokenAccount.emailAddress`.
- Codex 0.180.0: `codex login --device-auth -c
  cli_auth_credentials_store="file"`. It prints
  `https://auth.openai.com/codex/device` and a one-time code; stdin is
  closed. The credential is `auth.json` as written; the email comes from
  the id token. Failures are `Error logging in: <reason>` with exit 1:
  `device code login is not enabled for this Codex server…` (matched without
  regard to case) is `provider_error`, `device auth timed out after 15
  minutes` is `expired`.
- Grok and Kimi report `available: false`, `reason: "not_available_yet"`.

Fail closed: only an allowlisted URL (Claude `https://claude.ai` or
`https://platform.claude.com` under `/oauth/authorize`; Codex
`https://auth.openai.com/codex/device`) is ever reported. A CLI that prints
no recognisable prompt within `LOGIN_PROMPT_DEADLINE_SECONDS` (60), or ends
without one, fails with `prompt_unrecognized` and a sanitized transcript
(at most 60 lines of 300 characters; other links become `[link removed]`,
token-like runs `[redacted]`). Success is exit 0 plus a parsed credential
file with both an access and a refresh token, never a matched success line.

HTTP (every route except `/health` requires `X-Login-Auth` equal to
`LOGIN_SHARED_SECRET`; unset secret: HTTP 500 `login_secret_unset`; errors
are `{"detail": {"code": …}}`):

- `GET /health`: `{engines: {<engine>: {available, version, reason?}},
  max_attempts, secret_configured}`; with a valid secret also `attempts`
  (open ids). Public so compose `--wait` works before the secret exists.
- `POST /logins` `{attempt_id, engine, login_hint?}`: HTTP 201 view; 409
  `attempt_exists`, 429 `login_capacity` (`LOGIN_MAX_ATTEMPTS`, 4), 422
  `engine_unavailable`, `engine_invalid`, `login_hint_invalid`,
  `attempt_id_invalid`.
- `GET /logins/{id}?wait=0..25&since=<version>`: long-poll; answers when the
  view's `version` passes `since` or after `wait` seconds.
- `POST /logins/{id}/input` `{line}`: one line to the CLI's stdin (Claude
  only, at most 4096 characters, no control characters); 409
  `input_not_expected`.
- `POST /logins/{id}/collect`: `{attempt_id, engine, auth, identity:
  {email}}` with `Cache-Control: no-store`, repeatable while the attempt is
  `ready`; 409 `credential_not_ready`.
- `DELETE /logins/{id}`: stops and wipes; `{attempt_id, state}`.

View states: `starting`, `awaiting_user`, `exchanging`, `ready`, `failed`,
`expired`, `cancelled`, `closed`. The operator has
`LOGIN_USER_DEADLINE_SECONDS` (900) to finish; a `ready` credential is
retained for `LOGIN_RETENTION_SECONDS` (900) so the API can retry its store,
then wiped (`expired`).

Fixtures: `runner/fixtures/login/` holds the recorded pre-authentication
output of the pinned CLIs and the synthesized post-authentication lines
(provenance in its `README.md`); `runner/test_login_adapters.py` parses them.
Re-record them whenever a CLI pin moves.

## Chat runner (`chat-runner` service)

Iris Chat's answers come from the same image, started with `entrypoint.sh chat`
(`runner/chat_app.py`). Its routes and event stream are the "Runner protocol" in
[chat.md](chat.md); this section says how each CLI is driven.

| Engine | Transport | Iris tools | Resumes from |
| --- | --- | --- | --- |
| Claude | `--print`, stream-json in and out | MCP | the session JSONL |
| Codex | `app-server` (experimental API) | the client's own dynamic tools | the rollout JSONL; another tool set is `session_missing` |
| Grok | headless `stream-json`, prompt file with content blocks | MCP through `search_tool` / `use_tool`; `Read(**)` denied | `chat_history.jsonl`, `summary.json` |
| Kimi | `acp` | MCP, cut to the turn's list by `[tools] enabled` | `state.json`, the wire log and media; other instructions are `session_missing` |

- No CLI gets the Iris bearer token. It gets a loopback address of the turn
  (`runner/chat_mcp.py`) which lists and forwards only the tools in `mcp.tools`,
  and reports `tool_start` / `tool_end` for all four engines.
- A process that waits for the next turn of a spoken conversation (`runner/chat_warm.py`) has
  a private home with that account's credential for at most a minute. It has no bearer token:
  what it asks about the tools is answered from the turn before, and the turn that takes it
  brings its own.
- Attachments: images are native everywhere, PDFs native for Claude; for the
  others the text is extracted (pypdf) in a child process with time and memory
  limits.
- Settings: `RUNNER_SHARED_SECRET` (required), `CHAT_MAX_TURNS` (10),
  `CHAT_SESSIONS_DIR` (`/sessions`), `RUNNER_HOME_PARENT` (run homes).
- `probe_no_tools.py` also runs chat turns of all four CLIs against its stand-in
  provider (`probe_chat.py`): run it after every CLI pin change.
