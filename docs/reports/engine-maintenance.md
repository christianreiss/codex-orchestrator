# Engine maintenance — 2026-11-28

Run ID: `engine-maint-ec72d2c8` (2026-11-28). Full four-engine maintenance run
(Codex, Claude Code, Grok Build, Kimi Code), commissioned by the operator as one
of several parallel workstreams. Coordinator: native child of the coordinating
session (shared fleet identity `ec72d2c8-9ecc-4297-9e1f-4127a6618788`). Delivery
change from the coordinating session: integrate into this run's own integration
branch only. No merge into `main`, no push and no deploy; the coordinating
session merges, pushes and deploys together with the other workstreams. It also
assigns the wrapper `VERSION`. Research and implementation used separate native
subagents; every fix ran in its own branch and git worktree beside the repository.

## Baseline

- Integration worktree `/home/chris/Documents/Projects/AI/codex-orchestrator-wt-engine-maint-ec72d2c8`,
  branch `task/engine-maint-ec72d2c8-9ecc-4297-9e1f-4127a6618788`, base `origin/main`
  `0b40c83af1b6b5bbf7bc4e2806c2acd3fa411174` (clean), remote
  `ssh://git@git.alpha-labs.net:2222/eulotorium/codex-orchestrator.git`. The original
  checkout was occupied by the coordinating session and was not touched.
- Git Director: `git_register` and `git_join` for the integration worktree worked.
  Resource claims covered the integration worktree, every issue worktree and every
  task branch.
- Engines in the repository (`api/src/util/engine.ts`): codex, claude, grok, kimi.

| Engine | Managed install / launch target on biest | Runner pin at base | Upstream stable (2026-11-28) |
| --- | --- | --- | --- |
| Codex | 0.172.0 (`~/.cxx/engines/codex/0.172.0-76380842`, via the `~/.cxx/native-bin/codex` shim → `cxx native codex`) | 0.171.0 | 0.172.0 (`rust-v0.172.0`, `3d86e43b075adeba2193ec5c22ac92f55afd82e6`, 2026-11-24); npm alpha 0.174.0-alpha.9 |
| Claude Code | 2.1.332 (`~/.clx/state/claude-bin` → `~/.cxx/engines/claude/2.1.332-3623733947`); a 2.1.330 prefix is still on disk | 2.1.330 | npm latest = next = 2.1.332 (2026-11-24); `stable` tag 2.1.326 |
| Grok Build | no managed install | 1.0.92 | 1.0.92 (npm latest and `x.ai/cli/stable`); alpha 1.0.94 |
| Kimi Code | no managed install | 2.7.2 | 2.8.1 (`code.kimi.com/kimi-code/latest`, tag `62402f173c5a838a1c1f8fa263b637a22486fa39`, 2026-11-26) |

Unmanaged binaries that are not launch targets: `/usr/local/bin/codex` 0.153.4 and
`~/.npm-global/bin/claude` 2.1.263. Hosts with `latest` follow the version feeds
(`client-versions.ts`), so they already resolve to the upstream column.

Baseline checks at `0b40c83af`, before any change:

| Check | Result |
| --- | --- |
| API `npx tsc --noEmit` | passed |
| API `npm run lint` (final tree) | 0 errors, 227 warnings; the only warning in a task-changed file (`openai-keys.test.ts:44`, unused `Op`) predates this run |
| API units `npx vitest run` (`TEST_USE_DB` unset) | 611 files passed, 1 failed, 156 skipped; 9,455 tests passed, 1 failed, 1,402 skipped. The failure is pre-existing: `engine-parity.test.ts` "accounts for every residual parity-gate path with a reviewed exemption", because `gateway-route.test.ts` and `wrappers/cxx/internal/grok/native_winpkg_test.go` are untriaged |
| Frontend `npm run check` | svelte-check 0 errors, 1 existing warning (`CommunicatorApiSection` a11y); 1,107 tests passed; slop-grep clean |
| Go `go build ./...`, `go vet ./...`, `go test ./...` | passed; 84 packages ok |
| Runner `ruff check .` / `pytest -q` | clean / 285 passed, 2 skipped |

Environment notes:
- The system Go is 1.26.10 with `GOTOOLCHAIN=local`, while `wrappers/go.work`
  needs 1.26.11. All Go checks ran with `GOTOOLCHAIN=go1.26.11` from the module
  cache.
- `npx vitest run --maxWorkers=4` (the previous report's command) now fails with a
  tinypool `minThreads`/`maxThreads` conflict, so the suite ran with the configured
  pool.
- System `pytest` loads a user-site Home Assistant plugin that blocks sockets
  (185 errors). The runner checks ran in a clean venv,
  `~/.cache/em-engine-maint-20261128/venv`, with `runner/requirements*.txt`.

Disposable MySQL for this run: rootless Podman `cxo-test-mysql-em1128`, ID
`6043c6432e009d8d3974e5eb703908cb4890b71c2b0b7d2b9a1eeb34e0cc4831`, image
`docker.io/library/mysql:8.4` (8.4.13) digest
`sha256:8c233bad33d520a7aae1c1e619c3a9775f4a1ba2d463d692fada04ec7f40be00`,
`127.0.0.1:33068`, database `codex_test`, data in container storage on disk, not
tmpfs. Schema from `npm run test:db:setup` (358 statements) plus `npm run migrate`
(139 migrations).

## Assignment

| Engine | Research subagent | Implementation subagents |
| --- | --- | --- |
| Codex | research_codex (read-only, plus two follow-up probes) | CDX-SCHEMA-172; CDX-RETIRE-GRPC-172; MODELS-DEPRECATE (shared); RUNNER-PINS (shared) |
| Claude Code | research_claude (read-only, plus one follow-up) | CLX-SETTINGS-332; CLX-CLOUD-FLAGS; MODELS-DEPRECATE (shared); RUNNER-PINS (shared) |
| Grok Build | research_grok (read-only) | none: audit closed without changes (below) |
| Kimi Code | research_kimi (read-only) | CKX-AUDIT-281; RUNNER-PINS (shared) |

MODELS-DEPRECATE and RUNNER-PINS are cross-engine. Each went to exactly one
subagent, with acceptance criteria for every affected engine. MODELS-DEPRECATE was
also the single owner of `model-registry/data.ts`. CDX-SCHEMA-172 owned the
four-engine version stamps. The coordinator alone edited `CHANGELOG.md`, this
report and `public/admin`.

## Issue ledger

| ID | Engine | Finding | Result | Fix commit(s) |
| --- | --- | --- | --- | --- |
| CDX-SCHEMA-172 | Codex | Official 0.172.0 schema adds paths the editor did not accept | Fixed: 0.172 schema adopted, per-host 0.172.0 gate for every new path, Guardian V3 instruction cap and empty-only `permissions.<p>.credentials` checked at save and render; linear-time trim follow-up | `79dcc903d`, `cac93a337` |
| CDX-STAMPS-1128 | all | Coverage stamps in `NATIVE_CONFIG_SCOPES.md` and the editor | Fixed | `905c0f3af` |
| CDX-RETIRE-GRPC-172 | Codex | `features.code_mode_host_grpc` removed upstream | First version-blind (`6a499d97e`, migration 0157); per operator decision 2026-11-29 replaced by a per-host render gate (omitted for observed Codex ≥ 0.172.0), migration 0157 removed before release | `6a499d97e`, `75a09b963` |
| CDX-SOL-FLOOR | Codex | `gpt-6.2-sol` had no client floor; heals were host-blind | Fixed per operator decision 2026-11-29: `minCliVersion` 0.166.0; upgrades whose successor's floor is above the host's observed Codex are skipped at per-host render | `ca0aa17a5` |
| LOGIN-FIXTURES-1129 | Codex, Claude | Runner pins moved; web-login fixtures (from main) recorded at the old pins | Fixed: real pre-auth re-recordings at Claude 2.1.332 / Codex 0.172.0, new `save_failed` code end to end, two Codex adapter bugs fixed | `28c4e3c54`, `eb37fc824` |
| CDX-MODEL-56-RETIRE | Codex | GPT-5.6 Sol/Terra deprecated with named successors (retire 2026-12-23) | Fixed: removed, heal to `gpt-6.2-sol` / `gpt-6.1-terra`; e2e/fixture follow-up | `b1f142d28`, `af82d8b31` |
| CLX-MODEL-OPUS45 | Claude | Opus 4.5 deprecated 2026-11-23 (retire 2027-01-22) | Fixed: removed, heals to `claude-opus-5-5` (Sonnet 4.5 precedent) | `b1f142d28` |
| CDX-RUNNER-PIN-172 | Codex | Runner pin 0.171.0 behind stable | Fixed: 0.172.0 | `66b8c443f` |
| CLX-RUNNER-332 | Claude | Runner pin 2.1.330 behind latest | Fixed: 2.1.332 | `9a79555d4` |
| CKX-RUNNER-281 | Kimi | Runner pin 2.7.2 behind latest | Fixed: 2.8.1 | `496dcce68` |
| CLX-SETTINGS-332 | Claude | New `PreSkillShellCommand` hook event; `disableDirectMcpSkills` not classified | Fixed: accepted with a 2.1.332 gate, prompt/agent handlers rejected; managed-only | `574e80362` |
| CLX-CLOUD-FLAGS | Claude | `--cloud`/`--remote`/`--environment` start ungoverned cloud sessions | Fixed: refused in managed launches (production Go) | `53367a6b9` |
| CKX-AUDIT-281 | Kimi | Baseline 2.7.2 → 2.8.1, help snapshot incomplete | Fixed: stamp, snapshot incl. `import-sessions`/`install-desktop`, docs; review follow-up | `956fbeb77`, `2c8c23312` |
| CDX-MCP-LAZY-172 | Codex | `mcp_lazy_stdio_startup` stable/on | No impact shown offline; real-auth check open | none |
| CDX-ARGS-STAMP-172 | Codex | CLI grammar | 74 help scopes identical, oracle passes, no restamp | none |
| CLX-NATIVEARGS-332 | Claude | `auth logout --json`, `self-hosted-runner --log-file-no-follow` | Boolean / refused command, no table change | none |
| CKX-ARGS-283 | Kimi | Hidden `--socket`/`--managed-by` | Not tabled: commands refused by name | none |
| CKX-CONFIG-284 | Kimi | Managed OAuth refresh can replace top-level model fields | Documented open point (operator decision) | `2c8c23312` (docs) |
| CKX-MODEL-285 | Kimi | Default efforts, context, alias labels | Documented open operator decisions | `2c8c23312` (docs) |
| CGX-AUDIT-1092 | Grok | 1.0.92 audit | Clean, no change | none |

Merge commits into the integration branch: `81a24ec7c`, `c1b8241ad`, `878822647`,
`5e5251bf2`, `ca4e658f7`, `eb3e60390`, `946fb0f67` (conflict in the shared
`minimum` chain of `native-config-support.ts`, resolved by keeping both new gates),
`087891e8c`, `8fe9380ed`.

## Per-engine results

### Codex

Sources (fetched 2026-11-28):
- [rust-v0.172.0](https://github.com/openai/codex/releases/tag/rust-v0.172.0): commit
  `3d86e43b075adeba2193ec5c22ac92f55afd82e6`, tag object `fc3036db…`, published
  2026-11-24T00:03:55Z. rust-v0.171.0: `ccf9be8cc458bd6b8336fe84d68d8893f2691a5e`.
- `codex-rs/core/config.schema.json` SHA-256: 0.171
  `025625b51c9c7f51f87d89c5b5ec8a47acb6e4fe90737b95880fc1b3f9e52fdd` (equal to the repo
  copy at base), 0.172 `52fb96b1ff79a51bf9ce31695a4a22d4e80f57591d91bad5747b657f4e612bac`.
- `models-manager/models.json` is identical in 0.171 and 0.172:
  `d50b6749506d97e5f334dbabcb666eb1689f423cf3e88cfabdcf3c536b873068`.
- Managed binary 0.172.0 (amd64 musl):
  `ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d`.
- Runner musl tarballs 0.172.0, hashed from real downloads and equal to the release
  asset digests: amd64 `a2342a8f7f68f088be30620ccfe9cb84162c93a6b56177855961cda3ed6be392`,
  arm64 `0b99526c185a4425fe96a2214fb7b6a6a7f7c1471883b7afbebe97e15e83e79e`.
- Host account catalog `~/.codex/models_cache.json`, read only: fetched
  2026-11-27T21:38Z by codex-cli 0.172.0.

Configuration: the 0.171 → 0.172 schema diff only adds paths. Every new 0.172 path is accepted only for hosts that reported 0.172.0
(root settings and profile sidecars, even when false or empty):
`apps.<id>.tools.<tool>.approvals_reviewer`,
`features.connector_tool_result_passthrough`, `features.realtime_frames_local`,
`features.guardianv3.{housekeeper.*, reviewer.retrieval_instructions,
max_instruction_tokens, message_board_in_memory}`,
`tui.keymap.agents.{next_group, previous_group}` and
`permissions.<p>.credentials`. Two native load rules are enforced at save and
render, including on the merged document: Guardian V3 instruction text may not
exceed `max_instruction_tokens` (ceil of trimmed UTF-8 bytes / 4, Rust trim, only
when the cap is set, regardless of `enabled`), and `permissions.<p>.credentials`
must be an empty table. A native oracle (`codex-native-172.test.ts`,
`CODEX_NATIVE_TEST_BIN`) loads the cap table, the credentials cases and the
rendered documents through the real 0.172 binary and agreed on every case. A
follow-up replaced a quadratic trim regex (about 29 s on a 200,000-space input)
with a linear scan.

`code_mode_host_grpc` moved to `removed` in 0.172. Native 0.172 loads any value
silently and ignores it, while 0.171 still honours it (default `true`, an
explicit `false` turns it off). The first fix (`6a499d97e`) followed the 0.166
precedent and retired it version-blind, with migration 0157. Per the operator
decision of 2026-11-29 that was replaced (`75a09b963`): the key stays authorable
and stored (it is an ordinary 0.163-gated feature again) and the per-host render
omits it from root features, `native_settings.features` and every profile layer
only for hosts that reported Codex 0.172.0 or newer. Hosts on 0.163–0.171 keep
their explicit value; an unreported host is still refused by the 0.163 gate.
Migration 0157 was removed before release: it existed only on this branch and was
applied only to this run's destroyed test database (the migrator sorts whatever
files ship, so the number gap is harmless). It could not stay, because fleet
documents are shared by all hosts and the migration would have deleted the
opt-out the older hosts keep.

`mcp_lazy_stdio_startup` is now stable and on. A fixture probe on 0.171 and 0.172
started every stdio server at session start in 12 cold and warm runs, so the lazy
path never triggered offline (it needs a cached tool catalog from an authenticated
session). The managed `cxx communicator mcp codex` and `cxx agent mcp` servers do
no registration, claim or binding work at process start: binding happens on
`agent_listen`, and claim presence belongs to the communicator/receiver connection.
`required = true` fails closed when the server cannot start, so it is no
mitigation. Result: no impact shown, no change. Open point: one real-auth managed
launch, then the first `agent_*` call. Only if that fails, render
`features.mcp_lazy_stdio_startup = false` for managed 0.172+ hosts.

CLI: all 74 `--help` scopes are byte-identical between 0.171 and 0.172, `login` and
`logout` included. The `NATIVE_CODEX_ORACLE` nativeargs test passes on 0.172, so the
0.171 value-option snapshot was not restamped. The new internal first-argument
entry `--codex-run-as-sandbox-launcher` is the CLI re-executing itself and needs
no grammar entry. The exec-server Noise inbound falls under the existing
`exec-server` refusal.

Models/effort:
- GPT-5.6 Sol and GPT-5.6 Terra: the account catalog now carries an upgrade block
  with `retirement_at: 2026-12-23T20:00:00Z` and named successors `gpt-6.2-sol` and
  `gpt-6.1-terra`. That is an official deprecation, and a future retirement date
  does not suspend it. Both left the catalog and now heal to their successors with
  their efforts kept (all six efforts on both sides). Precedent: Sonnet 4.5
  (`4f5cfe6d8`). Provenance caveat: one account's catalog; the public models page
  does not show it yet.
- GPT-5.6 Luna has no upgrade block and stays.
- `gpt-6.1-luna` is still absent from the bundled catalog, the account cache and
  the models page, so it stays `liveCatalogRequired`.
- GPT-6.2 Sol: per the operator decision of 2026-11-29 it now has
  `minCliVersion` 0.166.0 (the bundled catalog's `minimal_client_version`,
  verified in the 0.172.0 binary). Heals are skipped per host when the
  successor's floor is above the host's observed Codex (unreported counts as
  below), so a 0.162–0.165 host keeps a stored GPT-5.6 Sol and its effort. GPT-6.2
  Astra got the same 0.166.0 floor in a second decision (`30bfd4eba`); nothing
  heals onto it today, and the fleet default `gpt-6-astra` has no floor.
- **Tiering unchanged.** The Astra default tier 5 is the registry default; the
  operator placements of 2026-11-26 (`versions.model_tier_overrides`) were not
  touched. A stored override for a removed id is ignored; a test covers that.

### Claude Code

Sources (fetched 2026-11-28):
- npm `@anthropic-ai/claude-code`: 2.1.330 (2026-11-20 19:16Z), 2.1.331 (11-23),
  2.1.332 (11-24 22:06Z). 2.1.332 main package integrity
  `sha512-tvSh6bLvEbd97APD31AnojOrRC3AmcRj5R8sF8QIQitu3x2ucOb1kKmTkGDw41kjva+CGJfpkt+wYouk6yv56Q==`.
- Managed binary 2.1.332: `a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026`.
  2.1.330: `f390eaa0814e6a1bff74cbb47acb74cb9c89d30ced809fe0af5af00c7bfe8ebb`.
- `anthropics/claude-code` main `0853251b4f1d68b64bd4d532775742194dc81f06`, CHANGELOG
  blob `df2a2fe3c9c021afb798cc06d9f2b27b9ac0f515`.
- code.claude.com docs: settings-reference `6d3573a6…`, hooks `85f4ba9f…`,
  model-config `1623662c…`, cli-reference `da4c034c…`.
- platform.claude.com model-deprecations `a52e76b0…`.

Configuration:
- The binary schema diff 2.1.330 → 2.1.332 adds three managed-only settings and
  removes none. `downloadsMirrorUrl`, `modelCatalogUrl` and `modelCatalogPublicKey`
  are internal and undocumented, so they stay unknown.
- All 251 settings-reference keys are covered. The one gap was
  `disableDirectMcpSkills`, which is now on the managed-only list.
- Hook events: 2.1.332 adds `PreSkillShellCommand`. It is now accepted as a tool
  event (`matcher`, `if`) with `command`, `http` and `mcp_tool` handlers. `prompt` and
  `agent` handlers are rejected, because Claude Code would block every matching
  command. The event is gated at 2.1.332 even with an empty array, because older
  CLIs show an "Unknown hook event" dialog in every interactive session.
- Hook handler fields, permission modes, effort enums and `modelSettings` are
  unchanged.
- `CLAUDE_CODE_OAUTH_TOKEN` may now start with `oat02-`. The repo checks only the
  `sk-ant-oat` prefix of stored credentials, so nothing is affected.

Models/effort: the bundled native catalog is byte-identical between 2.1.330 and
2.1.332 and matches the registry in defaults, efforts, advisor ranks and aliases.
- Opus 4.5 (`claude-opus-4-5-20251101`, alias `claude-opus-4-5`) was deprecated on
  2026-11-23 (retirement 2027-01-22) with the recommended replacement
  `claude-opus-5-5`. It left the catalog and heals to Opus 5.5. It had no effort
  control, so Opus 5.5 defaults apply. This is a Claude API notice.
- Sonnet 4.5 already heals (it retires 2026-11-30).
- Haiku 4.5 has no deprecation notice yet.
- **Tiering unchanged.**

CLI:
- Root and subcommand helps are identical except `auth`: a new hidden
  `auth logout --json`, which is a boolean, so no table entry is needed.
  `self-hosted-runner --log-file-no-follow` belongs to an already refused command.
- The Claude oracles (auth/nested-resume help, background services, profile
  selectors) pass on 2.1.332.
- The root flags `--cloud`, its deprecated alias `--remote`, and `--environment`
  create Anthropic-hosted cloud sessions, which the managed settings overlay,
  account lease and session identity cannot govern. No fleet launch path uses them.
  They are now refused like `--bg`, in a separately revertable commit. Root
  arguments are scanned only up to a real subcommand, so `plugin tag --remote` stays
  allowed; option values and everything after `--` stay opaque.
- `--teleport`, `--remote-control` and `--rc` stay allowed: they are local,
  process-owned sessions. Remote Control restarts with the overlay and lease were
  not verified with a live login.

Watch items:
- Skills over MCP (2.1.331+, beta) needs MCP protocol 2026-07-28 and the
  `io.modelcontextprotocol/skills` extension. The fleet MCP serves `2025-03-26`
  without that extension, so fleet Skills do not become native skills. A future
  protocol upgrade must keep that extension off.
- 2.1.332 `claude auth login` now exits 1 with a reason when a claude.ai login
  cannot be saved. 2.1.331 shortened the Console sign-in link. No repo code parses
  either; this was reported to the web-login workstream.

### Grok Build

Sources (fetched 2026-11-28):
- npm `@xai-official/grok`: latest 1.0.92 (2026-11-20), 1.0.93, alpha 1.0.94
  (2026-11-25). `x.ai/cli/stable` 1.0.92 and `x.ai/cli/alpha` 1.0.94.
- 1.0.92 tarballs: linux-x64 `e1bffe06ede232bf995617662ec7050ef90371bd974d1a631954b9636f8f6098`
  and linux-arm64 `8e3147773c561e4a26a29e566e18e11c7941df9709d3c3e4b2ecf0087da07513`.
  Their sha512 equals the pins in `runner/install-grok.mjs`.
- Decoded binary 1.0.92 (produced by the repo's `install-grok.mjs`):
  `add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb`, build `b06756fd6256`.
- Bundled config reference 1.0.92:
  `ff38e8d0ba54e357f58e211a873e57235a8c170829465ccbf872db43eb854387`.
- docs.x.ai settings pages render only with JavaScript. The changelog URL is still 404.

Audit result: no change needed. The 1.0.92 adoption of 2026-11-21 (`61e5a2475`) is
complete:
- The deferred 1.0.90–1.0.92 fields are gated and tested.
- `shared_daemon_keep_alive` is refused.
- `dashboard.grouping` and `features.workspace_dashboard` are accepted only for
  ≤1.0.89 layers and fail with "removed in Grok Build 1.0.90" on newer hosts.
- The variadic `[PROMPT]...` and optional `-p` are modelled in `grok_context.go`.
- The six Grok settings suites (279 tests) pass with `GROK_NATIVE_TEST_BIN` set to
  1.0.92 and to 1.0.94.
- The Grok nativeargs oracle passes on 1.0.92, 1.0.93 and 1.0.94.
- The help tree has 84 paths. 1.0.94 alpha adds `mcp list-tools` and `mcp login`.

Not adopted (alpha):
- 1.0.93: `features.keybindings`, `telemetry.otel_headers_helper`.
- 1.0.94: `features.login_dpop`, `cursor_hook_entries`,
  `hide_unanswerable_always_allow`, `ui.permission_mode = bypassPermissions`
  (an alias of `always-approve`) and `--sandbox disabled`.

`grok inspect` reports `folder_trust` and `privacy` as unrecognized. These are
inspector limits: `folder_trust` is documented in the bundled hooks guide, and
`privacy` is pager-only. Models: the offline fallback list is not a catalog, and no
authenticated catalog was used, so the "1.0.46, 2026-10-03" provenance stays.
**Tiering unchanged.** Login note for the web-login workstream:
`features.sign_in_chooser` and `features.login_dpop` are remote-gated when unset.
The repo does not set `GROK_SIGN_IN_CHOOSER` or `GROK_LOGIN_DPOP`, so a login
transcript can change without a version bump.

### Kimi Code

Sources (fetched 2026-11-28):
- `github.com/MoonshotAI/kimi-code` tags: 2.8.1 `62402f173c5a838a1c1f8fa263b637a22486fa39`,
  2.8.0 `46d9085f37c1b145ccfc82a24387e26aa940e94f`, 2.7.3
  `a8f643ad2e7f197d6ec4409b7cdad8a544afad86`, 2.7.2 `56145f849caa305d42acd09b67fb65d11146f887`.
- CDN manifest 2.8.1: `eab30efe5e66657ff402bfa3c09af2c2676c50e562a48d8652224f4a7d71c31d`.
  linux-x64 `88a9a7788fa4a6d6959b253de118446ec55ce9f106093a318a61bd369d242ad4`,
  linux-arm64 `7a467c3d7c765eda2d3277f7d156ca801fe35c0d44ea07b1f7d0e6f576145f16`.
- Official [model table](https://www.kimi.com/code/docs/en/kimi-code/models.html):
  HTML `d57b320b…bc6fa89`.

Configuration:
- 2.7.2 → 2.8.1 adds, removes and renames no config key or provider type.
  `kimi doctor config` gives identical verdicts for a fleet-shaped `config.toml`.
- Two experimental env flags are gone; the repo never used them.
- No gate and no migration are needed. The 2.5.3 floor stays.

CLI and lifecycle:
- `--help` for 34 command paths is byte-identical, and `apps/kimi-code/src/cli` has
  no diff.
- `login.ts` and `oauth.ts` are unchanged, so a 2.7.2 login fixture stays valid.
- The help snapshot is restamped to 2.8.1, with the missing `import-sessions` and
  `install-desktop` bodies added.
- The hidden `--socket`/`--managed-by` options of `web`/`server`/`rc` are
  deliberately not tabled, because those commands are refused by name before
  options are read.
- Print-mode exit code 4 (session held by another process) needs no handling: the
  receiver resumes with `-S`, and any non-zero exit already counts as a failed run.
  This was not tested against a live concurrent session.
- Stop hook: the hermetic canary (`TestKimiNativeHooksCanary`) passes on 2.5.3,
  2.6.3, 2.7.2 and 2.8.1. Repeated runs are flaky: 2.8.1 passed 20/20 and 8/20,
  2.7.2 passed 6/20 and 13/20. `-p` mode can run the Stop continuation but does not
  do it deterministically; `interface-ckx.md` says so.

Models/effort: the six ids, efforts and capabilities are unchanged. **Tiering
unchanged.** Open operator decisions, reported again with new evidence:
- Default effort: the provider default is `high` for the K3.x models and `max` for
  `kimi-for-coding`; the registry has the inverse. The fleet always writes
  `[thinking].effort` from the registry default. A mock-provider run on 2.7.2 and
  2.8.1 showed that this value wins over the model's `default_effort`, so this is
  purely a fleet cost/quality policy.
- Context: the table lists 1,048,576 for `kimi-for-coding`, which the fleet caps
  at 262,144.
- Labels: `kimi-for-coding` is currently K2.8 Preview and `kimi-for-coding-highspeed`
  is K2.7 Code Highspeed. The labels stay alias-neutral because the alias moves.

Open design point, not changed: Kimi's managed OAuth catalog refresh
(`packages/oauth/src/model-alias-merge.ts`) replaces the remote-owned model fields.
Only `[models.X.overrides]` survives, and the fleet renders those fields at top
level, so a refresh can replace them until the next sync. This is unchanged since
2.7.2 and was not verified without OAuth.

## Runner pins (RUNNER-PINS)

**The runner CLI pins changed.** Codex 0.171.0 → 0.172.0, Claude Code 2.1.330 →
2.1.332, Kimi 2.7.2 → 2.8.1; Grok stays 1.0.92. That is one commit per engine.
- `codex exec --json` event streams of 0.171 and 0.172 are identical against a mock
  Responses server, so `runner/app.py` needs no change.
- Kimi 2.8.1 still refuses `-p` with `--auto`.
- Real amd64 `podman build` passed with the Dockerfile's version assertions.
  In-image probes (non-root, `--network none`, read-only) printed `codex-cli
  0.172.0`, `2.1.332 (Claude Code)`, `grok 1.0.92 (b06756fd6256)` and `2.8.1`. The
  test image and the `python:3.12-slim` base it pulled were removed.
- Claude Code is still installed with `npm install -g` plus a version check, without
  an integrity pin. The 2.1.332 integrity string is recorded in `runner/README.md`
  for reference.

## Verification (integrated tree)

Checks ran on the integration branch after all issue merges (`946fb0f67`). The
later commits (Kimi docs fix, e2e/fixture fix, CHANGELOG, this report and the
`public/admin` build) change no file under `api/src`, `api/test`, `frontend/src`,
`wrappers`, `runner` or `scripts`; the API lint, the full API suite and the
frontend check were repeated on the final tree with identical results.

| Check | Result |
| --- | --- |
| API `npx tsc --noEmit` | passed |
| API units `env -u TEST_USE_DB npx vitest run` | 614 files passed, 1 failed, 157 skipped; 9,536 tests passed, 1 failed, 1,406 skipped. The failure is the pre-existing `engine-parity.test.ts` residual-path check (same two untriaged files as at base) |
| Native-binary API suites (`codex-native-*`, `grok-*`, `claude-332`, `codex-172`; `CODEX_NATIVE_TEST_BIN` 0.172.0, `GROK_NATIVE_TEST_BIN` 1.0.92) | 22 files, 944 passed |
| `model-tiers`, `managed-agents-features`, `wrapper-cli-surface` (at `8fe9380ed`) | 163 passed |
| `scripts/check-engine-parity.py` | 206 residual files, 204 exemptions, 2 untriaged (pre-existing), 0 stale |
| Go `go build ./...`, `go vet ./...`, gofmt on changed files | passed, gofmt clean |
| Go `go test -count=1 ./...` with `NATIVE_{CODEX,CLAUDE,GROK,KIMI}_ORACLE` set to 0.172.0 / 2.1.332 / 1.0.92 / 2.8.1 | all packages ok. A first run with a long `TMPDIR` failed five packages with `bind: invalid argument` (Unix socket path length, environment only); those five passed on rerun with the default `TMPDIR`. All native help oracles passed |
| Frontend `npm run check` | 0 errors, 1 pre-existing warning (`CommunicatorApiSection` a11y), 1,107 tests passed, slop-grep clean |
| Frontend `npm run build` | passed; `public/admin` rebuilt in this branch |
| Playwright (`admin-native-settings`, `admin-model-tiers`, `admin-codex-terra`, `admin-console`, `admin-settings-refresh`) | at `946fb0f67`: 111 passed, 2 failed (`admin-codex-terra` still asserted the removed GPT-5.6 Terra radio; task-caused). Fixed in `af82d8b31`: 113 passed, run by the implementer in its worktree at `af82d8b31` (integration tree plus that commit; the integration tree was not rerun after the merge) |
| Runner `ruff check .` / `pytest -q` (clean venv) | clean / 285 passed, 2 skipped |
| Runner image `podman build` + in-image version probes | passed (see Runner pins) |
| MySQL tier (disposable 8.4.13; `admin-settings`, `admin-engines`, `engines`, `db-migrations`, `gateway-upstream`, `v1`, `anthropic-v1`, `wrapper-v2`, `host-api`, Codex/Claude/Kimi/Grok migration tests) | 81 files, 570 of 587 tests passed as the unprivileged `codex` user; all 17 failures were environment: `CREATE DATABASE` denied and `SUPER`/binlog for triggers. Rerun of those 8 files as root: 18 of 21 passed, 3 timeouts (`baseline-recovery` ×2, `kimi-engine`). With `--testTimeout`/`--hookTimeout` raised: `kimi-engine` and 9 of 10 `baseline-recovery` tests passed. The remaining one, "recovers the distributed baseline then applies every shipped migration", has a hard-coded 120 s timeout and took 151 s; it also times out at base `0b40c83af` (130 s, same container), so it is pre-existing and environment-bound (slow container I/O), not caused by this run |

Not run: the full Playwright suite and the cross-browser config (only the
affected specs), the Agents preview "Model Class Check" in a browser (the
registry tiers are unchanged and `managed-agents-features.test.ts` passes), and
any real-auth managed launch. The MySQL tier above ran before the 2026-11-29
follow-up and was not repeated; the follow-up removed migration 0157 and changed
no SQL.

## Follow-up 2026-11-29: operator decisions and merge of main

The coordinating session accepted the run and decided the open points:

1. GPT-6.2 Sol gets `minCliVersion` 0.166.0 so 0.162–0.165 hosts are not healed
   onto it: `ca0aa17a5`. `codexModelUpgradesForHost` skips any upgrade whose
   successor's floor is above the host's observed Codex (unreported counts as
   below) in root, profiles, sidecars, native model keys, host overrides and
   the Model Class Check; host-less fleet normalization is unchanged.
2. The gRPC retirement applies only to hosts on Codex 0.172.0 or newer:
   `75a09b963` (see Codex above; migration 0157 removed).
3. The early heals (GPT-5.6 → 6.x, Opus 4.5 → 5.5) stay as they are.
4. The cloud-flag subcommand blind spot and CDX-MCP-LAZY-172 stay open (listed
   under Limits).
5. No `VERSION` bump: the release ships as cxx 0.9.220, which main carries.

Main `8f659871d` (quota pace, feedback sweep, web login, account drain and quota
stops with migrations 0154/0158) was merged with a normal merge (`8f0bc5a38`).
Conflicts: `CHANGELOG.md` (both lists kept) and `docs/auth-runner.md` (Kimi pin
paragraph plus the new Auth-login sidecar section). `public/admin` took neither
side and was rebuilt; the merge first also dropped the hand-maintained
`error.css`, `error-logo.svg` and `manual/articles/*.md`, which `e84ca0a90`
restored from main. `models.generated.ts`, `docs/model-tiers.md` and the wrapper
golden fixtures were regenerated from the merged sources.

Web-login fixtures (`28c4e3c54`, `eb37fc824`): real pre-auth recordings in
throwaway homes with the pinned binaries (Claude 2.1.332 `auth login --claudeai`
with and without `--email`, byte-identical to 2.1.330 apart from the hint; Codex
0.172.0 `login --device-auth`, only the banner version changed; device code
requested and left to expire, values redacted). No sign-in was completed and no
real account was used. `.synth` fixtures carry provenance in
`runner/fixtures/login/README.md`. New: `claude-2.1.332-save-failed.synth.stderr`
with the exact 2.1.332 string ("Couldn't log in: Couldn't save your login. …"),
located in the binary's `auth login` module (telemetry `Login not saved`). The
adapter reports it as `save_failed` (not retryable), and the API and console pass
it through ("The sign-in could not be saved"). Two existing Codex adapter bugs
were fixed: the "device code login is not enabled" match was case-sensitive and
never matched the real lower-case line, and a device-auth timeout now maps to
`expired`. A test now fails when a fixture name does not carry the Dockerfile pin.

Checks on `18d59a7b4` (superseded by the second follow-up below):

| Check | Result |
| --- | --- |
| API `npx tsc --noEmit` | passed |
| API `npm run lint` | 1 error, 229 warnings. The error is `no-control-regex` in `api/src/services/provider-login.ts:42` (`CODE_FORBIDDEN`), unchanged from main's web-login commit `a99bfcb4c`; pre-existing on main |
| API `env -u TEST_USE_DB npx vitest run` (under the shared lock) | 624 files passed, 1 failed, 157 skipped; 9,672 tests passed, 1 failed, 1,409 skipped. Only the pre-existing `engine-parity.test.ts` residual-path check fails |
| `scripts/check-engine-parity.py` | 205 residual files, 203 exemptions, 2 untriaged (pre-existing), 0 stale |
| `make test` in `wrappers/` (`GOTOOLCHAIN=auto`, default `TMPDIR`) | passed: 84 packages ok, merge-manifest and publish-release preflight regressions passed |
| Go `go build ./...`, `go vet ./...` | passed |
| Frontend `npm run check` | 0 errors, 1 pre-existing warning, 1,136 tests passed, slop clean |
| Frontend `npm run build` | passed; `public/admin` rebuilt |
| Playwright (`admin-native-settings`, `admin-model-tiers`, `admin-codex-terra`, `admin-console`, `admin-settings-refresh`, `admin-accounts-login`) | 127 passed (the webServer rebuild reproduced the committed `public/admin` byte for byte) |
| Runner `python3 -m unittest test_login_adapters` | 49 tests OK |
| Runner `pytest -q` (venv) / `ruff check .` | 334 passed, 2 skipped / clean |

### Second follow-up 2026-11-29: GPT-6.2 Astra floor and main 84cc0d8c6

The coordinating session accepted the removal of 0157 and the generic floor skip
with both caveats, and decided that GPT-6.2 Astra gets the same 0.166.0 floor
(`30bfd4eba`: one registry line, two tests, regenerated constants and golden
fixtures, docs). Main `84cc0d8c6` (multi-account phase 1, Codex phase 2) was
merged with a normal merge (`c67fddf16`). Only `public/admin` build output
conflicted; its conflicted chunks were dropped and the SPA rebuilt
(`0dd042e40`), keeping `error.css`, `error-logo.svg` and `manual/articles`
(identical to main). Main then moved to `f49dd0560` (Kimi phase 2, migration
0161), merged on top (`a60f3fc38`); only `CHANGELOG.md` conflicted and both
sides were kept. The generated model constants, `docs/model-tiers.md` and the
golden fixtures were regenerated from the merged sources (already current before
the Astra line). The `provider-login.ts:42` lint error stays for the coordinating
session's cleanup pass. The full API suite found one task-caused expectation,
the Luna launch-catalog test pinning `min_cli_versions`, fixed in `734036c7f`.

Checks on the final tree (`a60f3fc38`; the commit after it changes only this report):

| Check | Result |
| --- | --- |
| API `npx tsc --noEmit` | passed |
| API `npm run lint` | 1 error, 232 warnings; the error is the pre-existing `no-control-regex` at `provider-login.ts:42`, left for the cleanup pass |
| API `env -u TEST_USE_DB npx vitest run` (under the shared lock) | 627 files passed, 1 failed, 161 skipped; 9,694 tests passed, 1 failed, 1,434 skipped. The failure is the known `engine-parity.test.ts` residual-exemption check (2 untriaged files from main) |
| `scripts/check-engine-parity.py` | 210 residual files, 208 exemptions, 2 untriaged (`gateway-route.test.ts`, `grok/native_winpkg_test.go`, both from main), 0 stale |
| `make test` in `wrappers/` (`GOTOOLCHAIN=auto`, default `TMPDIR`) | passed: 85 packages ok |
| Go `go build ./...`, `go vet ./...` | passed |
| Frontend `npm run check` | 0 errors, 1 pre-existing warning, 1,137 tests passed |
| Frontend `npm run build` | passed; `public/admin` unchanged after the Playwright build |
| Playwright (same six specs, `--workers=1 --retries=0`) | 126 passed, 1 failed: `admin-console` "appearance menu … persists across reload" (`toBeFocused` timeout under load). Same frontend passed all 127 one run earlier; rerun alone with `--repeat-each=3` it passed 6/6, so a focus-timing flake |
| Runner `python3 -m unittest test_login_adapters` | 49 tests OK |
| Runner `pytest -q` (venv) / `ruff check .` | 334 passed, 2 skipped / clean |


## Limits and open points

- **Early heals:** GPT-5.6 Sol/Terra heal about 25 days before their 2026-12-23
  retirement and Opus 4.5 about two months before 2027-01-22. The GPT-5.6
  evidence is one account's catalog; the Opus notice is a Claude API notice.
  Upstream (provider-key) gateway forwards are not rewritten (tested).
- **GPT-6.2 Sol floor and fleet saves:** a host below 0.166.0 keeps a stored
  GPT-5.6 Sol only while the stored document still names it. Any fleet save
  (even of an unrelated field) heals the stored document to an explicit
  `gpt-6.2-sol`, and an explicit floored model fails strict delivery for a host
  below its floor ("run cdx update"), the documented Terra contract. Un-healed
  hosts keep a model the provider retires on 2026-12-23T20:00Z, so they must
  update Codex before then.
- **CDX-MCP-LAZY-172 (left open by operator decision):** one real-auth managed launch plus a first `agent_*` call
  is still open. Mitigation if it fails: `features.mcp_lazy_stdio_startup = false`
  for managed 0.172+ hosts.
- **Guardian V3 cap across files:** a cap in root settings with the text in a
  profile sidecar (or the reverse) is not checked across files; whether native
  Codex combines them is unverified.
- **Claude cloud-flag guard (left open by operator decision):** `-p plugin --cloud x` can still pass, because a
  subcommand-looking prompt word ends the root scan (the same pre-existing blind
  spot as `NativeSubcommandIndex`). No test covers a variadic option before the
  flag (`--tools Bash --cloud`). Remote Control/teleport with the overlay and
  lease were not verified with a live login.
- **Claude value-option tables:** no oracle compares them with native `--help`;
  they were checked by script for 2.1.332 only.
- **Claude runner:** still no npm integrity pin; only the exact version is checked.
- **Claude skills-over-MCP:** keep the `io.modelcontextprotocol/skills` extension
  off if the fleet MCP protocol is ever upgraded.
- **Kimi:** Stop-hook delivery in `-p` mode is non-deterministic; exit code 4
  against a live interactive session is untested; managed OAuth refresh vs.
  top-level model fields and the effort/context defaults are open operator
  decisions.
- **Grok:** 1.0.93/1.0.94 alpha features not adopted; login gates
  `sign_in_chooser`/`login_dpop` are remote-controlled.
- **Host observations (not changed):** about 13 leaked Codex 0.171
  `app-server --managed-daemon` process pairs under `/tmp/cxx-codex-native-check-*`
  since 2026-11-23 (origin unknown); a Claude 2.1.330 prefix survives pruning;
  `~/.cxx/cron.log` reports "installed binary differs".
- **Quota-stop workstream:** Codex 0.172 changed spend-limit error texts; any
  string matching there should be rechecked.

## Delivery and cleanup

- Integration branch `task/engine-maint-ec72d2c8-9ecc-4297-9e1f-4127a6618788`,
  base `0b40c83af`, with main merged in three times (`8f659871d` in `8f0bc5a38`, `84cc0d8c6` in `c67fddf16`, `f49dd0560` in `a60f3fc38`). Not merged into `main`, not pushed, not deployed; the
  coordinating session does that.
- **Production Go changed:** yes (`wrappers/cxx/internal/claude/runtime_auth.go`,
  `wrappers/cxx/internal/app/claude/main.go`, CLX-CLOUD-FLAGS). `wrappers/Makefile`
  `VERSION` was not bumped: per the coordinating session the release ships
  everything as cxx 0.9.220, which main already carries, and nothing has been
  deployed since 0.9.218.
- **Runner pins changed:** yes, Codex 0.172.0, Claude Code 2.1.332, Kimi 2.8.1;
  Grok unchanged. No repo code parses login output and this branch changes no
  login grammar, but the Claude pin brings two upstream transcript changes: the
  2.1.331 shorter Console sign-in link and 2.1.332 `auth login` exiting 1 with a
  reason when a claude.ai login cannot be saved. After merging main (which brought
  the web-login sidecar) the login fixtures were re-recorded at the new pins and
  the save failure is reported as `save_failed` (see the 2026-11-29 follow-up).
- **Migrations:** none. `0157_codex_172_retired_grpc.sql` was added and then removed before release (operator decision 2026-11-29); main's 0154 and 0158 are untouched.
- **Tiering unchanged** for all four engines.
- Likely conflict hotspots with parallel workstreams: `native-config-support.ts`,
  `codex-native-settings.ts`, `config-normalizer.ts`, `model-registry/data.ts`
  and its generated outputs (`frontend/src/lib/constants/models.generated.ts`,
  `wrappers/testdata/host-*.json(.sig)`), `docs/interface-{cdx,clx,ckx}.md`,
  `docs/NATIVE_CONFIG_SCOPES.md`, `CHANGELOG.md`, `runner/Dockerfile` and
  `runner/README.md`, `docs/auth-runner.md`, and `public/admin` (rebuild after
  the multi-stream merge).
- Cleanup: every issue worktree and task branch was removed after integration,
  and their claims were released. The integration worktree and its claim stay
  until the coordinating session confirms the merge. The disposable MySQL
  container is removed at the end of the run.
