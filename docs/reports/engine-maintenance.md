# Engine maintenance — 2026-12-09

Run ID: `engine-maint-caa55c65` (2026-12-09). This was a full four-engine maintenance run covering Codex, Claude Code, Grok Build and Kimi Code. It ran together with a feedback sweep in the same session.

- **Coordinator:** Virginia (`claude-opus-5-5`, agent `caa55c65-9433-4156-97fc-f17d1c94aaad`) on host01.
- **Research:** four read-only subagents, one per engine.
- **Implementation:** one subagent per confirmed issue, each in its own branch and git worktree.
- **Integration branch:** `maint-sweep-caa55c65`, base `d84d5b445` (main).
- **Release:** cxx 0.9.240, shipped together with the feedback sweep.

This report records what the branch contains and what was verified. Merge, push and deploy are recorded under "Delivery".

## Baseline

- Integration worktree: `/tmp/agents/caa55c65-9433-4156-97fc-f17d1c94aaad/integ`.
- Engines in the repository (`api/src/util/engine.ts`): codex, claude, grok, kimi.
- Baseline checks at `d84d5b445`, all green:
  - `tsc --noEmit`;
  - `vitest run test/unit`: 581 files, 9227 passed;
  - `go build`, `go vet` and `go test ./...` in `wrappers/cxx`.
- Research ran read-only against throwaway homes. No live login, refresh or inference was performed. Upstream sources were retrieved on 2026-12-09.

| Engine | Runner pin at base | Pin after this run | Upstream stable (2026-12-09) | Managed install on host01 |
| --- | --- | --- | --- | --- |
| Codex | 0.174.0 | **0.175.0** (0.174.0 recorded as fallback in `runner/README.md`) | 0.175.0 (`rust-v0.175.0`, commit `e238de1bcd1053af0d24da373a37391f5dd4df63`, 2026-12-09T01:53:45Z); alpha 0.176.0 / 0.177.0 | 0.175.0 |
| Claude Code | 2.1.336 | **2.1.337** | npm `latest` 2.1.337 (2026-12-04), `next` 2.1.340 (not used), `stable` 2.1.332 | 2.1.337 |
| Grok Build | 1.0.100 | **1.0.106** | npm `latest` / `x.ai/cli/stable` 1.0.106; alpha 1.0.109 (not used) | none |
| Kimi Code | 2.9.0 | **2.9.1** | CDN `latest` and npm `latest` 2.9.1 (2026-12-07, tag commit `7216a4ce554d24dc36c6584ff3a763d11369764c`) | none |

## Assignment

| Engine | Research subagent | Implementation subagents |
| --- | --- | --- |
| Codex | 1 (sonnet) | CDX-1, CDX-2, CDX-3, CDX-4, CDX-5, CDX-6 (one each) |
| Claude Code | 1 (sonnet) | CLX-1, CLX-2, CLX-3 (one each) |
| Grok Build | 1 (sonnet) | GROK-1 (with GROK-4, same cause), GROK-2, GROK-3 |
| Kimi Code | 1 (sonnet) | CKX-1, CKX-2 |

- CDX-6 came out of CDX-2's native tests against the real 0.175.0 binary.
- The only model-tier change, the removal of the retired Kimi K3 models, belonged to CKX-1 alone.
- The coordinator implemented no engine fix. It resolved merge conflicts only in shared docs, runner pin text and the settings-editor version labels.

## Issue ledger

| ID | Engine | Finding | Verdict | Commit(s) |
| --- | --- | --- | --- | --- |
| CDX-1 | Codex | Runner pin 0.174.0 behind fleet target 0.175.0 | fixed: pin 0.175.0 with hashed amd64/arm64 digests; `CODEX_REFRESH_SHAPE_VERSION` re-derived (manager.rs diff only adds a workload-identity accessor); device-auth fixture re-recorded, `.synth` renamed | `764900d45` |
| CDX-2 | Codex | 0.175 schema keys not authorable | fixed: 0.175.0 schema bundled (upstream sha256 `c6db7d66…57f8a6` plus the three preserved definitions, bundle `921bebf5…f28c28`), `needsCodex175` gate, `usage_url` load rules, editor label 0.175.0 | `145e869d0` |
| CDX-3 | Codex | `-c/--config` legacy-only from 0.175 (PR #65357) | fixed (docs only, no wrapper pre-flight) | `69e570fcb` |
| CDX-4 | Codex | Docs still list removed `cloud` / `apply` | fixed (docs + comment; reserved entries kept for older hosts) | `e002bb351` |
| CDX-5 | Codex | `--execute` assumed unset reviewer = `user`, while #65236 defaults to `auto_review` | **invalid**: #66480 reverted the default before the 0.175.0 tag; native probe against a mock Responses server shows `auto_review_enabled: false` when unset. No change; see open points | — |
| CDX-6 | Codex | Validator stricter than 0.175 (non-ASCII keybindings; Guardian entry cap > 9000) | fixed: relaxed forms accepted and gated by `needsCodex175` | `24411a030` |
| CLX-1 | Claude | Runner pin 2.1.336 behind `latest` 2.1.337 | fixed: digests hashed (x64 `e102f575…8990e282`, arm64 `1159d8c5…fb93ca`); login fixtures re-recorded (byte-identical to 2.1.336 apart from the faked link) and renamed; refresh shape unchanged; catalog checked (199 keys); editor label 2.1.337 | `d716e76d9` |
| CLX-2 | Claude | `clx accept-program` rejected as unknown subcommand | fixed (forwarded verbatim; wrapper Go) | `04f07579b` |
| CLX-3 | Claude | `desktopMcpServersListScope` reported as unknown | fixed (managed-only + Desktop reserved message) | `047edae15` |
| GROK-1 (+4) | Grok | Runner pin 1.0.100 six releases behind; stale stamps | fixed: pin 1.0.106 (sha512 integrities verified), reference digest `df2ed9be…f257c6e`, editor label 1.0.106; no login fixtures exist | `ae424f830`, `ad165bb97` |
| GROK-2 | Grok | Four new harmless settings unknown | fixed: `features.resume_cut_off_turn` (≥1.0.105), `ui.double_escape`, `ui.shortcut_hints`, `network.http_compatibility` (≥1.0.106); parity exemption for the new test | `e3d16c58e`, `d20a06661` |
| GROK-3 | Grok | `features.xai_subscription_route` refused only as unknown | fixed (isolated feature with reason; purge covers the new token file via whole-home removal) | `7196c48ce` |
| CKX-1 | Kimi | `k3`, `k3-256k` retire 2026-12-18T12:00Z (official models page) but stayed offered; no Kimi heal path | fixed: removed and healed to `k3.1-pro` (fleet config, host override, gateway default and requests, wrapper config, native-settings pool refs); healed `k3-256k` keeps 262,144 context; runner list updated | `494e23a9b` |
| CKX-2 | Kimi | Runner pin 2.9.0 behind 2.9.1 | fixed: pin 2.9.1 (manifest `63262007…bbc459054`, x64/arm64 binaries hashed); help snapshot restamped; editor label 2.9.1; no login fixtures exist | `07b6fdc6f` |

## Per-engine results

### Codex

- **Versions.** Hosts already follow GitHub `latest` (0.175.0). Only the runner was behind. The stale system binary `/usr/local/bin/codex` 0.153.4 on host01 is not the managed target.
- **Configuration.**
  - The 0.175 schema adds five paths plus their profile twins; nothing was removed. All are now authorable and gated to ≥0.175.0 hosts.
  - Every `-c` key the fleet injects itself is on 0.175's frozen allowlist (probed). User `-c` with non-legacy keys now fails natively, which is documented.
  - `features.multi_agent` and `apply_patch_freeform` in `runner/chatty.py` are harmless leftovers (deprecated / removed upstream, still accepted). This is a cleanup candidate, not a finding.
- **Models and effort.** No new public model. The registry matches the bundled catalog, the account catalog (0.174, 2026-12-08) and the public page. GPT-5.6 Sol/Terra and GPT-5.5 already heal.
- **Features.**
  - `exec --cloud`: refused (outside the managed lifecycle).
  - `cloud` / `apply` removed natively: reserved names kept.
  - Pets, `usage_url` and `max_conversation_width`: supported via CDX-2.
  - Plugin `hooks`: plugin-side, out of product.
- **Tiering unchanged.**

### Claude Code

- **Versions.** Host install and `latest` are 2.1.337. `next` 2.1.340 is not adopted. There is no 2.1.338 release.
- **Configuration.**
  - 256 documented settings keys were diffed against the catalog. Only `desktopMcpServersListScope` was unclassified (CLX-3).
  - `lockedEffortLevel` (2.1.340, managed-only) waits for `latest`.
- **Models and effort.**
  - Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5 are current, with no new model.
  - Effort defaults match (medium for the 5.5 generation and Fable 5.2).
  - Opus 4.5 is deprecated upstream (retires 2027-01-22) and already heals to Opus 5.5.
- **Features.**
  - `accept-program`: implemented (CLX-2).
  - Account-mismatch dialog (2.1.339): out of scope, because the fleet owns auth.
  - Remote Control, cloud sessions and gateway: refused by design.
  - The 2.1.337 `-p` exit-1 change under auto permission mode does not touch the runner, which uses no `--permission-mode`.
- **Tiering unchanged.**

### Grok Build

- **Versions.** The runner moves to 1.0.106. The help tree is byte-identical to 1.0.100 (86 paths), so grammar and help corpus are unchanged.
- **Configuration.**
  - Five new keys: four are accepted and gated (GROK-2); `xai_subscription_route` is refused (GROK-3).
  - `features.link_url_hiding` now defaults to true upstream.
  - New credential file `auth-xai-subscription-token.json` is covered by the private-home removal.
- **Models.** The binary carries the same model ids as 1.0.100. The authenticated catalog and the official model page were unreachable (403/404 from this host). The last live catalog verification was against 1.0.46.
- **Tiering unchanged.**

### Kimi Code

- **Versions.** The runner moves to 2.9.1. 2.9.1 contains three bug fixes; its 29 help scopes are byte-identical and there is no schema delta.
- **Configuration.** No gaps. `update_channel` stays refused, because it is org-managed and ignored in user config.
- **Models.** K3 and K3 256K retire 2026-12-18T12:00Z and are removed now with a heal to K3.1 Pro (CKX-1).
  - K3 moves from Tier 2 to K3.1 Pro's Tier 3 for healed selections.
  - The removed ids drop out of the generated tier table.
  - Operator tier placements stored for the old ids are ignored.
- **Tiering:** K3 and K3 256K are removed (they were Tier 2). Every other Kimi tier is unchanged.

## Verification (integrated tree)

See the "Verification" section of the delivery commit message and the coordinator's final report for the exact counts on the final tree. Checks run on the integrated branch:

- `npx tsc --noEmit`;
- `npx vitest run test/unit`;
- `go build`, `go vet` and `go test ./...` in `wrappers/cxx`;
- `python3 scripts/check-engine-parity.py`: 0 untriaged, 0 stale;
- runner `unittest` suites for login adapters, OAuth refresh, Dockerfile claims and the Kimi/Grok installers;
- DB-backed integration suites for messaging, coordination, git-director, secrets, admin-hosts, admin-settings, host-api, provider accounts and migrations, against a throwaway MySQL 8.4, with migration 0183 applied and re-applied;
- the frontend build.

Native checks performed by the implementers:
- Codex native suites ran against the real 0.175.0 binary (617 passed).
- `NATIVE_GROK_ORACLE` and `GROK_NATIVE_TEST_BIN` ran against 1.0.106.
- `NATIVE_KIMI_ORACLE` ran against 2.9.1.

The runner image was not built locally. Deploy builds it, and the Dockerfile verifies every pinned digest.

## Limits and open points

**Codex**
- **CDX-5 watch item:** if a later Codex restores the unset-reviewer `auto_review` default from #65236, `--execute` would switch Guardian off on hosts whose posture enables `guardian_approval` without `native_settings`.
- **Carried from 2026-12-04:**
  - Fleet MCP tools are unannotated, so headless `exec` refuses them.
  - CDX-MCP-LAZY real-auth launch is not verified.
  - Guardian V3 cap across files is not checked.

**Claude**
- `CLAUDE_DEFAULT_MODEL = claude-sonnet-5` versus upstream's default Opus 5.5 is still an operator question.
- `lockedEffortLevel` waits for `latest`.
- The Haiku 4.5 retirement date has passed with no notice.

**Grok**
- No authenticated catalog read. Floors for macOS and arm64 are assumed equal to x64.

**Kimi**
- The headless `-p` Stop regression is unchanged in 2.9.1 (canary fails as on 2.9.0). The `client_version_lock_kimi=2.8.1` decision is still the operator's.
- The provider defaults and context window for `kimi-for-coding` are still open operator decisions.

**All engines**
- Operator tier overrides, version locks and authenticated account catalogs were not read (production database or live auth).

## Delivery and cleanup

- Integration branch `maint-sweep-caa55c65`, base `d84d5b445`. It ships as cxx 0.9.240 (`wrappers/Makefile`), shared with the feedback sweep.
- **Production Go changed:** yes. CLX-2 (`accept-program`) belongs to the engine run; the libc, `quota_get` and `task_result` texts belong to the sweep.
- **Runner pins changed:** yes, all four engines. Deploy rebuilds the runner image.
- **Migrations:** none from engine maintenance; 0183 comes from the feedback sweep.
- **Tiering:** unchanged, except the removal of the retired Kimi K3 models.
- Worktrees, branches and scratch data are recorded in the coordinator's session ledger, not in this repository.
