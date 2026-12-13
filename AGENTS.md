# Agents & Responsibilities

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

Before landing an engine-agnostic feature, add Codex (`cdx`), Claude (`clx`), Grok (`cgx`), and Kimi (`ckx`) paths. Grok uses modern subscription OIDC only, with centrally owned refresh and access-only runtime projections; consult `docs/interface-cgx.md` for ownership, isolation, and receiver contracts. Intentional engine-specific deltas are:
- Kimi Code (`docs/interface-ckx.md`): `kimi-hooks-v1` has no idle push; peer and portal messages ring at prompt/Stop boundaries. `/kimi/v1` is off by default pending operator acceptance of subscription gateway terms. Native stream-json exposes no usage or stop reason. The server is the single OAuth refresher; every host/runner receives an access-only projection in a private `KIMI_CODE_HOME`.
- Grok specifics: Skills remain native on disk (`grok_skills` → `~/.grok/skills`); Codex and MCP-enabled Claude read fleet Skill content through MCP; subscription usage is fetched server-side for Dashboard/Accounts while CLI quota reporting and enforcement remain unavailable (1.0.75+ `grok usage` prints the plan limit natively, but the server-side billing fetch in `grok-usage.ts` stays the source of truth); posture projects only `[ui].permission_mode` (no sandbox); and a canonical Grok login must have exactly one refresher, so seeding always uses a dedicated device login.
- Multiple accounts (2026-11-28, phase 1 of `docs/reports/multi-account-engines.md`): every engine shares one pool model (leases, policy, `accounts list|add|use`, `account_status`/`account_switch`, identity rules, enrolment only on purpose). Live switching of a running scope is always on for Claude; Codex, Grok and Kimi need every lease of the scope advertising `switch_modes`. Since cxx 0.9.222 a lease states its modes only once a switch supervisor runs (Codex `restart` once its receiver app-server is attached, Kimi `restart`, Grok `live`); a launch without one states none and switches at the next launch only (`docs/interface-cdx.md` → *Live switching by restart*, `docs/interface-ckx.md` → *Account switching*, `docs/interface-cgx.md` → *Several Grok subscriptions and live switching*). The per-engine setting `account_live_switch_<engine>` is **on by default** for Codex, Grok and Kimi (operator decision 2026-11-30: the fleet owner has no second accounts for these engines to test with, so the other installations verify it); only an explicitly stored `'0'` turns it off, and then nothing moves while running; an unset key reads as on. Being on is no proof the provider accepts the move, and it changes nothing without a second account. The switch commit answers Claude/Codex with the full head and Grok/Kimi with the access-only projection (`switchCommitShape`). Deliberate delta (operator decision 2026-11-28): Claude keeps auto-enrolling a new identity from a secure host; Codex, Grok and Kimi require explicit enrolment (`accounts add`, admin, seed). Kimi refuses an unidentifiable login with a retryable 503 while `/me` is down, even for a sole account.
- Server-side runner work picks its account from the pool (2026-12-05, `api/src/services/server-account-lease.ts`): the emulated gateways, Chatty, AI assist drafts and the Claude judge (Git Director) lease one account per run (host 0) under the host launch rules and release it when the exec ends. All four engines, no delta: Codex/Claude load the account's stored credential and skip it when its access has expired (the server does not refresh those), Grok/Kimi take the account's access-only projection from their owner. Only an engine without any leasable account still uses the canonical head. AI assist drafts carry no Grok/Kimi owner, so they cannot run on those engines: they run on Codex, and on Claude when Codex is switched off or has no credential (2026-12-13, `draftEngine` in `account-task.ts`).
- Account drain to 100 % past the hand-over ceiling (2026-11-29, `fullDrainAllowed`): Claude under the `auto` policy only, because there a turn the provider refuses continues on another account by itself (live switch + quota-switch watchdog). Codex, Grok and Kimi drains keep the ceiling until a refused running session is shown to continue there.
- Replaced logins (2026-12-12, `api/src/services/auth-retention-rule.ts`): Grok and Kimi, which the server renews, are deleted after 7 days; Claude and Codex are kept for 180 days.
- Drain limit (2026-12-12): Codex, Claude and Kimi drain on their weekly window; Grok only while its billing period is weekly (`account_drain_unsupported_period` otherwise).
- Usage after a reset (2026-11-29, `claude-usage-read.ts`): Claude is read by the server when a window of its newest reading reset 10 min ago with nothing newer reported, and (operator decision 2026-12-10) once on an operator's Verify and once when a new account is created; always with the canonical access token and never a refresh (an expired token leaves the account unread), and never as a periodic poll; Codex, Grok and Kimi are polled server-side on an interval anyway (Codex additionally 10 min after a reset). Claude stays push-first because Anthropic's Consumer Terms restrict third-party use of subscription tokens. That read asks `?cedar_ember=1&skip_spend=1` with a Claude Code User-Agent (`claude-cli/<version> (external, cli)`), so it also stores the account's banked resets.
- Banked resets (2026-12-01, `api/src/services/banked-resets/`, `docs/interface-api.md` → *Banked resets (Claude)*): Claude-only. Anthropic serves them in the `cedar_ember` block of its OAuth usage answer, read by clx beside a running session (hourly) and by the server's read after a reset; no extra server poll and no refresh spend for idle accounts (operator decision 2026-12-01). Grant ids spend a reset and never leave the host; only `sha256(id)` is stored. Advice on when to spend one comes from the quota pace; spending stays manual. Codex, Grok and Kimi have no such read yet.
- Off-schedule resets (2026-12-01, `api/src/services/quota-reset-early.ts`): a stored reading that falls far below the previous one before that reading's stated reset is a reset (OpenAI's free resets, a spent Claude banked reset); it ends the exhaustion marker, re-evaluates the pool and is shown and pushed for a day. Compared for Codex (every server poll) and Claude (every stored statusline report); Grok (billing period) and Kimi readings are not compared yet.
- Rejected-refresh report (`rejected_canonical`, cxx 0.9.218): Claude-only. Claude Code blanks both tokens when the provider refuses a refresh, so `clx` can report the installed canonical; Codex 0.172.0 leaves `auth.json` unchanged and only prints a sign-in hint, so `cdx` has no marker to report (`docs/interface-cdx.md`). Grok and Kimi refresh centrally and need none.
- Full-account verification (2026-12-04, `runner/app.py` `_usage_limited_probe_result`, `runner-client.ts` `withClaudeProfileFallback`): a Claude or Codex CLI probe that exits with a subscription usage limit is `ok` + `auth_limited`, since full accounts are the normal case. Only Claude additionally settles an inconclusive verdict through the quota-free OAuth profile (`claude-identity.ts`); Codex has no quota-free check in the verify path, and Grok/Kimi verify through their own metadata endpoints, which do not depend on quota.
- Provider API credit (2026-12-04, `api/src/services/provider-credit/`, `docs/interface-api.md` → *Monthly API credit*): OpenAI and Anthropic keys only, by design: they are the providers whose plans include monthly API credit and the only ones with a price table here. The credit lives on the provider key (`provider_api_keys.credit_*`); the forward meters each answer's usage against the dated price table, and keys with credit left are tried first, soonest reset first. An unknown model is priced at the provider's most expensive rate, never 0. The earlier Admin-API organisation reading (`provider_billing_orgs`) was removed by migration 0177 (operator decision 2026-12-04: the keys are the credit). Kimi has its wallet snapshot (`kimi-usage.ts`), Grok its billing fetch (`grok-usage.ts`).
- Rejected-login failure class (`failure: "auth"`, cxx 0.9.223, server flag `failure_account_v1`): Claude (`StopFailure` `authentication_failed`) and Codex (`unauthorized` on a turn its own connection saw fail) report it. Grok reuses the Claude hook classifier, but no real Grok `authentication_failed` payload has been captured yet; Kimi sends none because no Kimi rejected-login error class is captured (`docs/interface-cgx.md`, `docs/interface-ckx.md`).
- macOS Keychain (2026-12-04, cxx 0.9.234, `wrappers/cxx/internal/claudekeychain`, `docs/interface-clx.md`): Claude-only and darwin-only. Claude Code 2.1.336 moves its login into an unlocked login Keychain, which would take it out of fleet sync, so every Claude process clx starts gets a `security` stand-in first on `PATH` (and a pinned `PATH` in the `--settings` overlay) that refuses only Claude Code's credential items; purge, logout and uninstall also delete leftover Keychain items. Codex, Grok and Kimi keep file-based credentials on macOS and need none. `cxx emergency claude` and a raw `claude` are not covered.
- Session housekeeping (2026-12-12, cxx 0.9.248, `wrappers/cxx/internal/housekeeping`): Claude is cleaned beside running sessions on Linux, because each session is its own files and Claude registers what a process has open; Codex, Grok and Kimi share databases or runtime state and still need an idle engine.
- Native session age sweep (2026-12-13, `wrappers/cxx/internal/claude` `applyRuntimeCleanupPeriod`, `docs/interface-clx.md` → *Session housekeeping*): Claude-only. Claude Code deletes transcripts after `cleanupPeriodDays` and ignores fleet protection, so clx sets it to 3650 in its `--settings` overlay while fleet housekeeping completes runs on that host. No native age sweep of Codex, Grok or Kimi sessions is known, so nothing is set for them.
- Account-move dialog (2026-12-11, `api/src/services/claude-account-dialog.ts`, `docs/interface-clx.md` → *Account moves*): Claude-only. Claude Code 2.1.339 asks before a session continues on another account or organization, and 2.1.341 makes `claude -p --resume` refuse such a session; pool moves trigger both. clx 0.9.242 sets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` in its `--settings` overlay while the fleet setting `claude_skip_account_dialog` is on (default on). Codex, Grok and Kimi have no such guard.
- Fleet auto-compact (2026-12-09, `api/src/services/claude-auto-compact.ts`, `docs/interface-clx.md` → *Auto-compact*): Claude-only. clx 0.9.241 puts per-model `autoCompactWindow` entries for every offered Claude model into its `--settings` overlay, default `auto`. They outrank user, project and local settings and `native_settings` windows. Claude Code 2.1.337 ignores a top-level `"auto"` there, so the server never sends one. Codex, Grok and Kimi have no auto-compact window offer.
- Console provider sign-in (Accounts → "Sign in here", `auth-login` sidecar, `api/src/services/provider-login.ts`): Claude and Codex only for now. Grok and Kimi report `available: false`, `reason: "not_available_yet"` (temporary delta) until an attended console login has been observed; for Kimi a renewal also cannot detect a wrong account, because Kimi has no provider identity.
- Gateway web search (2026-11-29, `api/src/services/anthropic-web-search.ts`, `runner/websearch.py`): the emulated `/anthropic/v1` source answers Anthropic's `web_search` server tool on the Claude backend only, through the CLI's native WebSearch. Codex, Grok and Kimi backends refuse that server tool (`tools_not_supported`, never a fallback); upstream sources forward tools 1:1 on every surface.
- Gateway client tools (2026-12-06, `api/src/services/gateway-tools/`, `docs/interface-api.md` → *Client tools on the emulated source*): custom/function tools run on every emulated surface and backend through a nonce-tagged text protocol in the system prompt, with one corrected retry and then 502 `tool_call_invalid`. No engine has built-in tools in a runner turn (`runner/no_tools.py`, `docs/auth-runner.md` → *Inference only*); `runner/probe_no_tools.py` proves it with the pinned CLIs, and CI runs it on every runner image.
- ChatGPT quota lanes / `--lane` / `POST /host/lane` — Codex/ChatGPT-only concept. The Spark lane itself is retired (2026-09-29): `spark` heals to a cleared preference.
- Effort naming and persistence differ by engine: Codex writes `model_reasoning_effort` to `config.toml`. Claude's fleet field is `effortLevel`, rendered into `settings.json` as `modelSettings[canonicalModel].effortLevel`; only older models also receive the compatible top-level key. Newer models ignore top-level user effort. Do not send the Codex key to Claude or confuse either CLI setting with the Anthropic API's `effort` request parameter.
- GitHub-release CLI download — Claude CLI ships via npm; `clx update` / `clx cron run` install a pinned private copy with `npm install --prefix` under `~/.cxx/engines/claude` (no global npm, no sudo), or, when npm is absent, the pinned native binary from the registry's platform package (sha512-verified).
- SSH alt-screen suppression — Claude CLI handles its own terminal state.
- OpenAI auth is `Bearer`-only (matches OpenAI's public API); the Anthropic-compatible API accepts Bearer / `x-api-key` / raw token (matches Anthropic's public API).
- Runner prompts that start with `/` (2026-12-13, `docs/auth-runner.md` → *Inference only*): Claude gets them as a stream-json message marked `client_composed` (`claude.stream_input`), Grok gets them `--verbatim` inside its own `<user_query>` wrapper (`grok.user_query`); otherwise both CLIs answer `/context` themselves. Codex and Kimi send such a prompt as written and need nothing. Grok runner turns also set `GROK_TURN_SUMMARY=0` (`grok.RUN_ENV`); its session-title request stays, because Grok 1.0.106 has no switch for it. `probe_no_tools.py` checks all of this on every CLI pin change.

Conversely, some features are **Claude-only** (`clx`) because Codex has no on-disk analogue — do not force a cdx path for these:
- Claude-native collections — subagents (`~/.claude/agents/*.md`), slash-commands (`~/.claude/commands/*.md`), output-styles (`~/.claude/output-styles/*.md`). Stored in the `claude_artifacts` table (one row per item, discriminated by `kind`), bundled to claude hosts only via `/sync/bootstrap`, written + manifest-pruned by the wrapper. See `docs/interface-clx.md`.
- `settings.json` sub-blocks (`model` / `modelSettings` / hooks / statusLine / permissions / env) baked into the rendered Claude settings **partial** and **deep-merged** into the user's `~/.claude/settings.json` (never wholesale-overwritten). The fleet owns only `owned_paths`; user-authored keys are preserved. Codex `config.toml` is the server text followed by the user's own `[mcp_servers.*]` tables (cxx 0.9.224); every other key follows the fleet, and `$CODEX_HOME/.cxx-managed-mcp.json` records which MCP names the fleet owns.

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
- Push only when explicitly requested. Use `origin` unless the user names another remote; a remote named `github` is never implicit. One exception: an instruction to deploy covers pushing the same `main` commit to `github`, because CI runs there and the deploy accepts only commits that passed.
- Before a push to `main` run `scripts/gate.sh`: the fast checks CI runs, for the changed trees only (`--all` for every suite). `git config core.hooksPath .githooks` makes Git run it on every push to `main`. A red check is fixed, not pushed, whoever caused it.
- Never create or switch Git branches unless explicitly instructed; the Git Director's task branch and linked worktree for an occupied checkout are the standing exception.

### Delivery & Runtime Safety

- **NO BACKUPS, NO ROLLBACK IMAGES.** Bareos backs up this system and git is the rollback: to undo a release, deploy an earlier commit. Never create backups, database dumps, storage archives, credential/config copies or rollback image tags (`docker tag … rollback…`), and never keep old images around "just in case". Deploy with `scripts/deploy.sh`; it creates none of these (`--no-backup` is a harmless no-op, `--backup` was removed).
- CI runs on GitHub (`.github/workflows/ci.yml`). `all-green` is the one result. When it passes on `main`, CI fast-forwards the branch `stable`; `bin/orchestrator update` follows `stable`, and `scripts/deploy.sh` refuses a commit `stable` does not contain. `--allow-untested-commit` overrides that for an emergency only; name it in the report. A suite that reads a new path outside its own tree needs that path in `.github/ci-paths.json`.
- Deploy, publish, restart production services, and run production migrations only when the user’s request explicitly includes that side effect.
- Update `CHANGELOG.md` (newest date first, grouped under `# YYYY-MM-DD` headers with items listed below each date) for any behavior visible to humans.
- For an explicitly requested rollout that changes Docker services or baked wrapper binaries, rebuild + restart the stack.
- Schema change ⇒ add `api/src/db/migrations/NNNN_*.sql` (idempotent) **and** update `schema.ts` in the same commit. The migration runner applies it on boot and in `scripts/deploy.sh`; never hand-pipe SQL into the mysql container, and never edit an already-applied migration when a new number will do.
- Never lose `AUTH_ENCRYPTION_KEY`; secretbox protects API keys + auth payloads. Bootstrapped into `.env` if missing.
- API kill switch (`/admin/api/state`) blocks every route except `/admin/api/state`.
- When AGENTS/cdx/clx/cgx behavior changes, also update `docs/interface-*.md`, dashboard copy, and wrapper code as needed.
- Quota tracking supports both ChatGPT (Codex) and Claude usage quotas. The admin dashboard shows per-engine usage breakdowns.

## Repo Snapshot

- `api/src/server.ts` is the entrypoint: boots env, registers plugins (auth, CORS, envelope), wires services, and mounts route groups under `api/src/routes/`.
- `api/src/services/host-auth.ts` + `host-management.ts` + `api/src/control-plane/state/host-registration.ts` own host registration, IP binding + roaming, insecure host windows (0–480 min, default stored window 10 min; initial provisioning window 30 min), and pruning.
- `api/src/services/runner-validation.ts` + `runner-client.ts` probe `AUTH_RUNNER_URL`, validate uploaded canonical auth before `/auth` store persists it, and can return `updated_auth`. Runner failures set `runner_state=fail`; `/auth` retrieve still serves, but `/auth` store is blocked when runner is unreachable or returns non-OK.
- The wrapper bakery v2 services (`api/src/services/wrapper-config.ts`, `wrapper-bin-registry.ts`, `wrapper-download.ts`, `wrapper-signing-key.ts`, `wrapper-transition.ts`) compose typed per-engine host JSON configs signed with Ed25519 and serve one Go `cxx` artifact through the compatible Codex/Claude download surfaces.
- `api/src/services/skills.ts`, `agents.ts`, `client-config.ts`, and `mcp-memories.ts` back skill, AGENTS, config, and MCP-memory sync APIs/tables.
- `api/src/services/provider-login.ts` + `login-runner-client.ts` drive console provider sign-in: the `auth-login` compose service (same `runner/` image, `runner/login_app.py` + `login_adapters.py`, own `auth_login` network, `AUTH_LOGIN_URL` / `AUTH_LOGIN_SHARED_SECRET`) runs the pinned vendor CLI login in a throwaway home; attempts live in API memory (a restart makes them `interrupted`), and the credential goes through the pooled canonical store as `source_kind: "web_login"`. Login fixtures in `runner/fixtures/login/` are re-recorded when a CLI pin moves.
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
   - `AUTH_RUNNER_VERIFY_TTL_SECONDS` / `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` bound the dynamic probe schedule; runner telemetry lives in `versions` (`runner_state`, `runner_last_*`).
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
   - `/admin/api/state` is the only reachable route when API kill switch is on.
   - `/admin/hosts/*` manages secure/insecure/roaming/IPv4/curl/reverse-DNS, lane/model/version overrides, VIP, insecure approvals/domain allows, auth clear/delete, and temporary expiry.
   - `/admin/quota-mode` manages `quota_hard_fail`, `quota_limit_percent` (clamped 50–100), and `quota_week_partition` (`off|5|7`); `/admin/hosts/{id}/vip` forces warn-only behavior for VIP hosts.
   - `/admin/config*`, `/admin/agents*`, `/admin/skills*`, `/admin/memories/*`, `/admin/logs`, and `/admin/ws/info` back dashboard operations.

## Operational Checkpoints

- A fresh installation is provisioned by `bin/install.sh` (twelve re-runnable steps; `bin/setup.sh` is a shim for it) and then by the `/admin/setup` wizard. `--json` emits one object per step on stdout with the human UI on stderr, `--non-interactive` reports every missing value at once, and `doctor` maps each failing check to the command that fixes it. An empty database is bootstrapped by `migrate.js --init-schema`, which applies `api/src/db/baseline/schema.sql` only when no application tables exist and then migrates on top.
- **A new install has no `client_config_documents` row, and without one the managed feature context reports `config_missing` and disables skills, memory, projects and secrets before their own switches are read.** `POST /admin/model-defaults/:engine` (and the admin config store routes) create it; the `GET` returns an unpersisted default. The wizard's Fleet defaults step writes Codex defaults even on Skip for exactly this reason, and setup status keeps a `fleet_defaults` next action open until the row exists.
- Troubleshoot hosts with `CODEX_DEBUG=1 cdx --version`; shows baked base URL + masked API key.
- Validate local `~/.codex/auth.json`: must include `last_refresh` + either `auths` entries or `tokens.access_token`. Server synthesizes `auths = {"api.openai.com": ...}` when only tokens exist.
- Insecure hosts auto-open on register for 30 minutes unless `duration_minutes` overrides it; stored sliding window is clamped 0–480 minutes (default 10). Insecure retrieve and lane calls extend the active window; MCP calls do not.
- Pruning runs on register/auth flows and admin stale-host passes: removes expired hosts, inactive hosts (`inactivity_window_days`, default 30, max 60, 0 disables inactivity pruning), and never-provisioned hosts older than 30 minutes; logs `host.pruned`.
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
