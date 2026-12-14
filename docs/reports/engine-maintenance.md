# Engine maintenance — 2026-12-13

Run date: 2026-12-13. This was a full four-engine maintenance run covering Codex, Claude Code, Grok Build and Kimi Code. It ran together with a feedback sweep.

- **Coordinator:** Vivien (agent, `claude-opus-5-5`).
- **Research:** four read-only subagents, one per engine. Upstream sources were retrieved on 2026-12-13. No login, refresh or provider inference was performed.
- **Implementation:** one subagent per engine, each in its own branch and git worktree, based on `af32f17ee`.
- **Integration branch:** `overhaul/p255-int`.
- **Release:** cxx 0.9.255, shipped together with the feedback sweep.

This report records what the branch contains and what was verified. Merge, push and deploy are recorded under "Delivery".

## Runner pins

| Engine | Pin before | Pin after | Upstream stable (2026-12-13) |
| --- | --- | --- | --- |
| Codex | 0.177.3 | **0.177.3** (unchanged) | 0.177.4. It differs from 0.177.3 by one TUI-only commit. The schema and help corpus were adopted from 0.177.4. |
| Claude Code | 2.1.337 | **2.1.346** | npm `latest` and `next` 2.1.346 |
| Grok Build | 1.0.106 | **1.0.112** | npm `latest` and `x.ai/cli/stable` 1.0.112 |
| Kimi Code | 2.9.1 | **2.10.0** | CDN `latest` and npm `latest` 2.10.0 |

- The Kimi installer gained a SHA-256 pin for 2.9.1 in a parallel package (`30dd9eed9`). At integration the integrator moved that pin to the 2.10.0 binary digests (linux-x64 `065a4111…`, linux-arm64 `e45cd5ef…`), re-checked them against the real downloads on 2026-12-13, and updated `runner/test_install_kimi.py` (merge `1a94824ab`).
- Claude Code and Codex hosts already follow upstream `latest`. Only the runner image and the stamps lagged.

## Assignment

| Engine | Research | Implementation |
| --- | --- | --- |
| Codex | 1 read-only subagent | 1 subagent, branch `overhaul/eng-codex` |
| Claude Code | 1 read-only subagent | 1 subagent, branch `overhaul/eng-claude` |
| Grok Build | 1 read-only subagent | 1 subagent, branch `overhaul/eng-grok` |
| Kimi Code | 1 read-only subagent | 1 subagent, branch `overhaul/eng-kimi` |

The coordinator implemented no engine fix. It merged the four branches and resolved conflicts in shared docs, runner pin text and the Kimi installer digests.

## Issue ledger

### Codex

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-CODEX-01 | Schema 0.176/0.177 not adopted; 23 new paths refused as unknown | fixed: schema is now upstream 0.177.4 (sha256 `0b12ffb2…2e8f`) plus the three retained definitions. `needsCodex176` and `needsCodex177` gate the new keys per host version, and older hosts are refused with the minimum version. Verified: new `codex-native-177` suite (failed first), the 175 and 167 suites, `tsc`, lint (0 errors, 42 warnings), and an opt-in oracle that loads a rendered document through the real 0.177.4 binary. | `06c43f1e4` |
| ENG-CODEX-02 | `code_mode_host_grpc` and `skill_search` still authorable although removed upstream | dropped: the removed paths are already handled per host, so no new work was needed | none |
| ENG-CODEX-03 | Help-corpus snapshot was 0.174.0 | fixed: restamped to 0.177.4. The only value-option delta is `--env <ENV_ID>` on four `exec` scopes, and `apply` and `cloud*` are gone. Verified: `go test ./internal/nativeargs` with and without the live oracle (the old snapshot failed against the real binary); `gofmt`, `go vet`. | `5159a038a` |
| ENG-CODEX-04 | Optional runner pin 0.177.4 | dropped: 0.177.4 is TUI-only, so the pin stays 0.177.3 | none |

### Claude Code

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-CLAUDE-01 | Runner pin nine releases behind `latest` | fixed: pin 2.1.346 with sha256 digests hashed from the real packages (x64 `b76dfbed…`, arm64 `da5e5a2b…`). The OAuth refresh request shape was proven unchanged offline against a local mock endpoint (four scenarios, requests byte-identical to 2.1.337), so `CLAUDE_REFRESH_SHAPE_VERSION` moved to 2.1.346. Login fixtures re-recorded (identical to 2.1.337 apart from the pin). Verified: image build (amd64) with digest check, `probe_no_tools.py` all ok, runner pytest 416 passed / 2 skipped, ruff clean, `NATIVE_CLAUDE_ORACLE` Go tests on 2.1.346. | `8ea619003` |
| ENG-CLAUDE-02 | Settings catalog behind 2.1.341-2.1.346 | fixed: `precomputeCompactionEnabled`, `sandbox.credentials.preset` (2.1.341+) and `sandbox.allowNewRepositories` (2.1.346+) accepted; `customHeadersHelper` refused with a reason; `lockedEffortLevel`, `allowManagedModsOnly`, `permissions.webFetchAllowRulesSkipAsk` and `sandbox.allowManagedExcludedCommandsOnly` refused as managed-only. Floors were bisected on npm packages. Verified: new `claude-346-settings` suite (19 tests, failed first), 253 related unit tests, `tsc`, lint, frontend check, e2e `admin-native-settings` 28 passed, and the real 2.1.346 `claude doctor` accepts the keys. | `edefd170a` |
| ENG-CLAUDE-03 | Registry evidence comment stale | fixed (comment only, no model change). Verified: `model-tiers` and `managed-agents-features` tests (168 passed). | `36d619ae7` |
| ENG-CLAUDE-04 | none | does not exist in the research report; nothing was invented | none |
| ENG-CLAUDE-05 | Native `claude login` / `logout` are pointers since 2.1.345; the wrapper forwarded them verbatim and could report an upload that never happened | fixed (real break): the wrapper sends `auth login` / `auth logout` on the native path too. Verified: new Go test (failed first), `go test ./internal/app/claude/`, `go vet`, `gofmt`. | `5ed9f5aed` |
| ENG-CLAUDE-06 | `--restricted` (2.1.346) ignores user, project and local settings | fixed (docs only): the flag passes through; the effect is documented in `docs/interface-clx.md` | `eac38eea8` |
| ENG-CLAUDE-07 | New finding: `NativeSubcommandIndex` (`wrappers/cxx/internal/claude/runtime_auth.go:620`) treats `claude -p login` as a command; Claude Code reads it as a prompt | open: recorded in the ledger and documented as a known gap in `docs/interface-clx.md`. The fix belongs in the shared classifier, which the installer and service guards also use. | none |

### Grok Build

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-GROK-01 | Runner pin 1.0.106 six releases behind | fixed: pin 1.0.112 with sha512 integrities for x64 and arm64, confirmed by hashing the downloaded packages. The help tree is identical to 1.0.100 apart from one `worktree rm` sentence, so the grammar corpus stays. Verified: image build (`grok --version` = 1.0.112), `probe_no_tools.py` green for all engines, runner pytest 416 passed / 2 skipped. Grok has no login fixtures. | `dbc4f9313` |
| ENG-GROK-02 | Three user settings not authorable | fixed: `features.saved_cloud_turns`, `features.collapsed_shortcuts_footer` and `features.cursor_project_policy` are booleans gated on CLI 1.0.111, with layers. The floor was proven with the real offline inspector (1.0.106 and 1.0.110 reject, 1.0.111 and 1.0.112 accept). Verified: new `grok-1112-settings` suite, 492 unit tests passed, `tsc`, lint. | `9a1f79d4e` |
| ENG-GROK-03 | Requirements-only keys refused only as unknown | fixed: `features.headless_team_check`, `first_party_plugin_list_check`, `third_party_plugin_import_check`, `endpoints.backend_url` and `sandbox.profiles` are refused with a reason, also inside `version_overrides`. `features.remote_fetch` and hook event names were checked and left unchanged. Verified: new `grok-1112-policy` suite, all grok and native unit tests, `tsc`, lint. | `bba6ef413` |
| ENG-GROK-04 | A team policy refusal of headless or always-approve runs could read as a rejected login | fixed: for a Grok launch the StopFailure classifier now reports it as `blocked`. Verified: new Go test `TestGrokTeamPolicyRefusalIsBlockedNotAuth` under the race profile, `gofmt`, `go vet`. The test uses the binary's quoted wording, because no real payload was captured. | `c184325a3` |
| ENG-GROK-05 | `docs/interface-cgx.md` stale (1.0.106) | fixed (docs only): stable section, help-corpus note, new "Grok 1.0.112 settings" section; matching lines in `NATIVE_CONFIG_SCOPES.md` and `engine-parity.md` | `7f31a30ac` |

### Kimi Code

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-KIMI-00 | Runner pin and reviewed baseline 2.9.1, upstream 2.10.0 | fixed: pin 2.10.0; help snapshot restamped (source commit `1597e9c3…`, binary sha256 `065a4111…`, scope text byte-identical). Installer digests moved at integration, see "Runner pins". Verified: runner pytest 416 passed / 2 skipped, ruff clean, `sh -n install-kimi.sh`, `go test -race ./internal/nativeargs`, and the same package against the real 2.10.0 binary (`NATIVE_KIMI_ORACLE`, 34 scopes, 0 diff). Kimi has no login fixtures. | `d3c900cb5` |
| ENG-KIMI-01 | Removed `database.global_search`, `search`, `search_sync_session_cap`, `search_sync_debounce_ms` still accepted | fixed: new input is refused with a reason; `database.base` stays; stored values are never written to `config.toml` and, after the integration review, are dropped from the stored settings on the next save (`7270629c2`), because keeping them made every later Kimi settings save fail with 422. Verified: new tests (5 failed first), 78 settings tests and 245 related tests passed, `tsc`, lint. | `b2e4a94d1` |
| ENG-KIMI-03 | Housekeeping did not remove Kimi 2.10's derived session index | fixed: `database/session-index-v5.sqlite` with `-wal` and `-shm` are removed inside the existing fence. Verified: new test (failed first), `make test-race` across the module, `go vet`, `staticcheck`. | `d7676ca2b` |
| ENG-KIMI-04 | Provider display labels for `kimi-for-coding` aliases | dropped: `docs/interface-ckx.md` already records that the aliases name moving provider models, so fleet labels stay alias-neutral | none |

## Per-engine results

### Codex

- **Sources and versions.** GitHub releases of `openai/codex` (0.177.4 published 2026-12-12), the `config.schema.json` of each tag, the managed 0.177.4 binary (`--help` tree of 67 command paths, `features list`, bundled catalog) and the public models page. The runner pin stays 0.177.3, because 0.177.0 and 0.175.0 are rejected by the provider for `gpt-6.3-astra`.
- **Configuration.** The schema diff 0.175.0 to 0.177.4 adds keys only; no root key changed. All are now authorable and gated per host version (0.176.0, 0.177.0). The omitted plugin MCP `enabled` key keeps meaning "bundled value". The Guardian elastic-budget default change affects no rule, because sections are validated only when budgeting is explicitly true.
- **Models and effort.** No change. The registry matches the bundled catalog, the account catalog of this host (13 models) and the public page. `gpt-5.6-sol` and `gpt-5.6-terra` already heal.
- **Features.** Cloud, Bedrock/Vertex and the shared daemon commands stay out of the managed lifecycle. `exec --cloud` stays refused.
- **Tiering unverändert.**

### Claude Code

- **Sources and versions.** npm `latest` 2.1.346, release notes 2.1.339 to 2.1.346, the managed 2.1.346 binary (`--help`, `auth login --help`, `claude doctor`), and the models and model-config pages of 2026-12-13.
- **Configuration.** See ENG-CLAUDE-02. `proxyAuthHelper` has no settings-index row and was not added.
- **Models and effort.** No change. The four current models, the active older ones and the healed retired ones were re-checked. `claude-mythos-*` appears in the API tables but not in Claude Code and was not added.
- **Features.** Native `login` / `logout` rewrite (ENG-CLAUDE-05). `--restricted` passes through. The account-mismatch dialog (2.1.339) was already handled.
- **Tiering unverändert.**

### Grok Build

- **Sources and versions.** npm `@xai-official/grok`, `x.ai/cli/stable`, the unpacked 1.0.106 and 1.0.112 binaries (`--version`, help tree of 86 paths, embedded config reference diffed: 811 to 820 rows, nothing removed), and the API model page.
- **Configuration.** Three new user booleans authored, five requirements-only or host-local keys refused with a reason. New file `auth-xai-subscription-token.json` is already covered by private-home removal (from the 2026-12-09 run).
- **Models and effort.** No change. No text model was added, retired or deprecated on the API model page.
- **Features.** Team headless refusal reported as `blocked`. Agent serve/worker modes and cloud sessions stay outside the managed lifecycle.
- **Tiering unverändert.**

### Kimi Code

- **Sources and versions.** CDN and npm `latest` 2.10.0, the 2.10.0 and 2.9.1 binaries (run against a loopback provider, throwaway home), `kimi doctor config` on the golden managed config, and the official models and config pages.
- **Configuration.** 2.10.0 removes global full-text search and moves the session index to `database/session-index-v5.sqlite`. The 34 help scopes are byte-identical. The new `zstd` object in the manifest is ignored by the installer and the Go manifest reader.
- **Models and effort.** No change. `k3` and `k3-256k` (retire 2026-12-18T12:00Z) were already removed and healed to `k3.1-pro` on 2026-12-09.
- **Features.** Tower mode and `read_media_merged` are experimental and not adopted.
- **Tiering unverändert.**

## Wrapper and release

- Go code changed in `wrappers/cxx`: `ENG-CLAUDE-05` (`internal/app/claude`), `ENG-GROK-04` (Grok failure classifier), `ENG-KIMI-03` (`internal/housekeeping/sqlite.go`). The Codex and Kimi `nativeargs` changes are tests and testdata only. Hosts get these changes with cxx 0.9.255.
- Runner pins changed for Claude Code, Grok Build and Kimi Code. Codex is unchanged. Deploy rebuilds the runner image.
- No migrations come from engine maintenance.

## Limits and open points

**Not verified in this run**
- Integrated-tree results of the full suites are recorded in the coordinator's final report, not here. The Codex implementer saw the full `make test-race` only through its tail output.
- The arm64 runner images were not built. The Claude Code, Grok and Kimi arm64 digests were checked against the downloaded packages or manifests only.
- The Kimi runner image was not built by the implementer and `probe_no_tools.py` was not run for the 2.10.0 pin. The image workflow and deploy check it.
- "Index rebuilt with live sessions present" on Kimi 2.10 is not proven end to end. Only "absent index file does not error" is.
- The Grok team-refusal test uses the binary's wording. No real Grok payload was captured.
- No authenticated model catalog was read for any engine, and operator tier overrides and version locks (production state) were not read.

**Codex**
- `gpt-6.1-luna` stays unconfirmed and gated.
- Whether `gateway_oauth.credentials_store` shares the new `disabled` value was not verified.
- `CODEX_DEFAULT_MODEL = gpt-6-astra` while the bundled default is `gpt-6.3-astra`: an operator policy question.

**Claude Code**
- ENG-CLAUDE-07 is open (see the ledger).
- `CLAUDE_DEFAULT_MODEL = claude-sonnet-5` versus upstream's Opus 5.5 default remains an operator question.
- Whether the receiver plugin's hooks run under `--restricted` was not measured.
- `claudekeychain.VerifiedClaudeVersion` (macOS, 2.1.336) was not re-verified.
- `proxyAuthHelper` and `claude-mythos-*` stay unadded.

**Grok Build**
- The registry id `grok-4.7-build-fast` cannot be confirmed from the binary (`grok-4.7[fast=true]` and `grok-4.7-high-fast` appear instead). An operator check with `grok models` on a real login is needed.
- Release notes for 1.0.107 to 1.0.112 are not published at a readable URL.
- Floors come from string presence in the linux-x64 artifact. macOS and arm64 are assumed equal.

**Kimi Code**
- The headless `-p` Stop-hook regression is unchanged in 2.10.0 (the canary fails as on 2.9.0 and 2.9.1). The `client_version_lock_kimi` decision stays with the operator.
- Provider defaults and the context window for `kimi-for-coding` remain open operator decisions.
- The CDN manifest checksum can change if the vendor republishes the manifest. The pin verifies the per-platform binary digests, which are stable.

## Delivery

- Merged to `main` as `ed0e96116` through PR #7 after CI `all-green`. Pushed to `origin` and `github`; CI moved `stable` to the same commit.
- Deployed to production on 2026-12-14 with `scripts/deploy.sh --no-backup`.
- Verified after the deploy:
  - every service healthy, 0 error-level log lines in the following hour, boot 11.1 s;
  - the runner container reports Claude Code 2.1.346, Grok 1.0.112 and Kimi Code 2.10.0;
  - every schedule run since the deploy completed.
- Rollback: deploy `64c4aa4e9` (0.9.254).
