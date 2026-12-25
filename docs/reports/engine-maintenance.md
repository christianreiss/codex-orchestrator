# Engine maintenance — 2026-12-25

Run date: 2026-12-25, plan `gateway-credit-drain`, step S8. This was a full four-engine run covering Codex, Claude Code, Grok Build and Kimi Code. It ran together with a feedback sweep. Earlier runs are in the Git history of this file.

- **Coordinator:** Lotta (agent `92aea558`, `claude-opus-5-6`).
- **Research:** four read-only subagents, one per engine, on `d6c4869e8`. Upstream sources were retrieved on 2026-12-25. No login was completed, no token refreshed and no provider inference run.
- **Implementation:** separate subagents, each in its own branch and git worktree. Findings over the same files went to one subagent in sequence, one commit per finding.
- **Integration branch:** `maint-92aea558`.
- **Release:** cxx 1.1.20, shipped together with the feedback sweep.

## Runner pins

| Engine | Pin before | Pin after | Upstream stable (2026-12-25) |
| --- | --- | --- | --- |
| Codex | 0.177.3 | **0.180.0** | 0.180.0, published 2026-12-23, tag commit `cc8ab2ea5` |
| Claude Code | 2.1.355 | **2.1.358** | npm `latest` and `next` 2.1.358; `stable` 2.1.352 is older than the pin |
| Grok Build | 1.0.112 | **1.0.116** | npm `latest` and `x.ai/cli/stable` 1.0.116, published 2026-12-17 |
| Kimi Code | 2.10.0 | **2.11.0** | CDN and npm `latest` 2.11.0, released 2026-12-23 |

Every digest was hashed from the real downloads, amd64 and arm64.

## Assignment

| Engine | Research | Implementation (branch `eng-<name>-92aea558`) |
| --- | --- | --- |
| Codex | 1 subagent | `codex-01` (01, 05), `codex-02` (02, 03, 04), `codex-06` (06, 08), `codex-07` (07) |
| Claude Code | 1 subagent | `claude-08` (08, 10, 13), `claude-09` (09, 12), `claude-11` (11) |
| Grok Build | 1 subagent | `grok-01`, `grok-02`, `grok-03` |
| Kimi Code | 1 subagent | `kimi-00` (00, 01), `kimi-02`, `kimi-03`, `kimi-04`, `kimi-05` (07, 06, 05) |

The coordinator implemented no engine fix. It merged the branches, resolved conflicts in version lines and shared docs, and reviewed the patches.

## Issue ledger

IDs are per run; they do not continue the numbering of 2026-12-13, except for Claude Code.

### Codex

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-CODEX-01 | 0.180's value flags on `exec`, `review` and `app-server` were read as commands or prompts; `--effort` broke a launch under the latest-only policy | fixed: eight flags take one value, `--effort` sets the effort in the policy and in `EffortContext`; help snapshot 0.180.0, live oracle green | `1cebbb195` |
| ENG-CODEX-02 | Schema 0.178 to 0.180 not adopted | fixed: upstream schema plus four retained definitions, `needsCodex178/179/180`, native rules for shadow split, gateway OAuth delivery and credential masking. `chatgpt_account_switching`, `rollout_image_blobs` and `tui.recap_2026_seen` are refused with a reason. Removed keys are omitted per host | `d46b8f050` |
| ENG-CODEX-03 | Guardian elastic budgets validated by the 0.175 rule | fixed: exact sum below 0.176, at most 128000 from 0.176, shared table from 0.178; oracles against 0.175.0, 0.177.4 and 0.180.0 | `9ce5a6a8d` |
| ENG-CODEX-04 | An authored `features.command_sessions_world_state` was dropped on current hosts | fixed: omitted for 0.174 and 0.175 only | `b1d1be43a` |
| ENG-CODEX-05 | `cdx --execute` switched off the review chosen with `--approvals-reviewer` | fixed; reproduced with the native binary first | `257db5b7f` |
| ENG-CODEX-06 | `gpt-6.2-cyber` and seven more models missing from the price table; the fallback was lower than a listed price | fixed: rows added, the fallback takes the highest listed rate per token type | `01d851ade` |
| ENG-CODEX-07 | Runner pin three minors behind | fixed: 0.180.0, login fixtures re-recorded, draft errors keep the provider's message | `4259070ee` |
| ENG-CODEX-08 | Speed tiers undercounted (Fast flat ×2, unknown ×1) | fixed: factor per model and tier, an unknown tier at the highest factor | `43f123748` |

### Claude Code

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-CLAUDE-07 | `claude -p login` read as a command (open since 2026-12-13) | closed: fixed by `c03387318`, re-measured on 2.1.358 | `c03387318` |
| ENG-CLAUDE-08 | Settings catalog behind 2.1.347 to 2.1.358 | fixed: `sandbox.filesystem.ask` gated at 2.1.354, `sandbox.network.allowLocalPorts` at 2.1.352, `skipAutoPermissionPrompt` retired, five scope-bound keys name their scope | `b5077fe46` |
| ENG-CLAUDE-09 | Status card and launchpad showed a stale effort for Mythos 5.2 and the family aliases | fixed; the list stays hard-coded, because the signed catalog does not carry this property | `6db6069be` |
| ENG-CLAUDE-10 | `CLAUDE_CODE_WEB_SEARCH_MODEL` and `CLAUDE_CODE_AUTO_MODE_MODEL` neither healed nor gated | fixed | `9bf615ee6` |
| ENG-CLAUDE-11 | Runner pin 2.1.355 | fixed: 2.1.358, login fixtures re-recorded, refresh shape re-proven; the probe now plays a simulated web search | `9d8ed7c37` |
| ENG-CLAUDE-12 | Three hidden value options unknown, doc drift | fixed; `NATIVE_CLAUDE_ORACLE` green on 2.1.358 | `fe2c9a493` |
| ENG-CLAUDE-13 | The Mythos fallback skipped the structured `env` block and was undone by it (found during 10) | fixed for all ten model env keys | `b56ef28ea` |

### Grok Build

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-GROK-01 | Runner pin four releases behind | fixed: 1.0.116 | `bbcb28cc5` |
| ENG-GROK-02 | Root `--fork [ID_OR_TITLE]` unknown: login, logout, update and worker commands after it missed the managed route and refusals. `--resume <id> --worktree` kept the source identity | both reproduced and fixed; help corpus 1.0.116, oracle green | `09051a204` |
| ENG-GROK-03 | Ten user settings of 1.0.113 to 1.0.116 not authorable, attempts capped at 32 | fixed, each with its measured floor; `features.required_team_plugins` refused with a reason | `8f4d002cc` |

### Kimi Code

| ID | Finding | Verdict | Commit |
| --- | --- | --- | --- |
| ENG-KIMI-00 | Runner pin 2.10.0 | fixed: 2.11.0 with `cloud_instructions = false`, so a runner turn never waits for or runs under a remotely fetched prompt | `53e9951b4` |
| ENG-KIMI-01 | Prompts that start with `-` fail on 2.11.0 | fixed: the runner passes a 0600 file, hosts on 2.11.0 or newer stdin, older ones `--prompt=<text>`; 300 KB prompts proven on the real binary, and the prompt no longer shows in the process list there | `110701135` |
| ENG-KIMI-02 | The main agent's hooks were taken for a subagent's: no idle after an interrupt | fixed; a subagent's `Stop` no longer marks the root idle | `9fff25496` |
| ENG-KIMI-03 | Native argument tables behind 2.11.0 | fixed: `--stdin`, `--file` and `doctor path` tabled, `-p` reads its value as native does, and the model policy sees `-m` behind `-p`; 35 help scopes match 2.11.0 | `0c7777475` |
| ENG-KIMI-04 | `k3.2-flash` missing | fixed: catalog, launch catalog, gateway, runner, Tier 2 | `56c327a65` |
| ENG-KIMI-05 | Settings of 2.10.1 and 2.11.0 refused | fixed; provider registries, `update_channel` and `wait_for` refused with a reason | `be71c55d9` |
| ENG-KIMI-06 | Subagent pool follows the 2.11.0 model | fixed, gated on 2.11.0; the editor warns about keys 2.11 ignores | `85637d6e0` |
| ENG-KIMI-07 | Retired K3 stayed in the subagent pool | fixed: keys and default heal to K3.1 Pro | `a6e6c95b7` |

## Per-engine results

### Codex

- **Sources.** GitHub releases, tags and `config.schema.json` of `openai/codex` 0.177.4 to 0.180.0, the 0.180.0 binary (67 help scopes, bundled catalog), the public models and pricing pages.
- **Models and effort.** No change. The bundled catalog is byte-identical in 0.177.3 and 0.180.0. GPT-5.6 Sol and Terra retired in Codex on 2026-12-23 and already heal to the documented successors.
- **Features.** Saved ChatGPT accounts stay refused, because they store other logins' refresh tokens in the file the fleet syncs. Cloud tasks stay outside the managed lifecycle.
- **Tiering unverändert.**

### Claude Code

- **Sources.** npm, the `anthropics/claude-code` changelog, code.claude.com settings, model, environment and CLI references, platform.claude.com model, deprecation and pricing pages, the CVP article, and the 2.1.358 binary against a local mock.
- **Models and effort.** No change. Default efforts were measured on the wire for all 17 registry entries and match. Prices match.
- **Mythos (account-gated).** `claude-mythos-5-2` and `-5-1` keep their `entitlement` marker. The production readings `claude_model_access:<id>` were compared on 2026-12-25: the model lists of DLS and Buffies name both ids, those of ICS and Private name none, and `cvp_verified` is set for exactly DLS and Buffies. The offer gate and the switch restriction are in place by code and tests. `claude-mythos-5` stays out, because no verified account lists it.
- **Tiering unverändert.**

### Grok Build

- **Sources.** npm, `x.ai/cli/stable`, docs.grok.com, and the 1.0.112 to 1.0.116 binaries (help tree of 86 paths, embedded config reference, offline `inspect --json` for the floors).
- **Models and effort.** No change.
- **Features.** Prompt hooks stay refused, because the native shell does not answer them. `features.own_mode_session_takeover` is accepted and its risk for managed sessions documented.
- **Tiering unverändert.**

### Kimi Code

- **Sources.** CDN and npm, source at `5ee2c92e3`, the 2.5.3, 2.10.0 and 2.11.0 binaries against a loopback provider, the official model and config pages.
- **Models and effort.** `k3.2-flash` added. K3 and K3 256K stay retired here; Moonshot withdrew the announced date and now lists them as "retiring soon".
- **Features.** `auto_review` and cloud instructions can be authored but are not enabled. ACP steering, Tower, `kimi web` and the desktop app stay outside the managed lifecycle.
- **Tiering:** `k3.2-flash` none → **Tier 2**. Moonshot positions it for everyday, high-volume execution, with K3.1 Pro stronger for planning and review. No other tier changed. The operator overrides (three Codex Astra models at Tier 4) are untouched.

## Verification

All on the integrated branch, 2026-12-25:

- `scripts/gate.sh --all` (types, lint, build, guards, frontend, wrappers, runner). The pre-push hook repeats it for the released commit.
- Full API suite: 13,684 passed, 1,839 skipped (no database here; CI runs them), 1 shellcheck timeout under load that passes alone.
- Full Go suite: green except the host-specific communicator test named below.
- Runner: 429 passed, 6 skipped, ruff clean.
- Runner image built for amd64; all four CLIs report their pins, and `probe_no_tools.py` passes all 38 cases in the image without network.
- Browser tests of the native settings, provider key and API access pages.
- Native oracles against the real binaries: Codex 0.180.0, Claude Code 2.1.358, Grok 1.0.116, Kimi 2.11.0.

## Limits and open points

**Operator decisions**
- `CODEX_DEFAULT_MODEL` is `gpt-6-astra`, `CLAUDE_DEFAULT_MODEL` `claude-sonnet-5`, and production serves Claude with `claude-opus-5`; upstream defaults are GPT-6.3 Astra and Opus 5.6.
- `kimi-for-coding` is documented with up to 1,048,576 context, the fleet caps it at 262,144. The fleet's default efforts for it and for K3.1 Pro differ from the provider's.
- Cloud instructions are on by default in Kimi 2.11.0 for signed-in models: Moonshot can supply a main-agent prompt to interactive sessions. The fleet leaves the key unset.

**Known gaps**
- The runner's Codex refresh request sends `scope` where the CLI sends `refresh_reason`. This is old and works; matching it needs a test with a real token.
- OpenAI's surcharges for regional processing (+10 %) and Private Inference (+40 %) are not in the credit estimate. The Ultrafast factor of the two GPT-6.2 models is promotional and doubles on 2027-03-01.
- Codex 0.178 and newer accept `usage_url` together with `requires_openai_auth = true`; the fleet still refuses it.
- `cxx transfer` and `cxx project file` still fall back to Codex outside a session.
- The wrapper still shows the top-level effort for the Claude selections `best`, `opusplan` and `default`.
- Kimi's headless Stop continuation still fails upstream; the canary stays red at that check.
- Kimi asks Moonshot for the instructions a business workspace admin publishes (`business_system_prompt`) at every start, in 2.10.0 as well, and has no switch for it. Such a text would reach runner turns, and a hanging endpoint delays them by a few seconds.
- `TestStalledDaemonReaderIsDisconnectedPromptly` (`internal/communicator`) fails on hosts whose TCP buffers may grow large (biest: 64 MiB): its 16 MB never fill them, so nothing stalls. The code is unchanged and the test passes in CI; it needs a volume above the host's limit.
- From 2027-02-28 Anthropic's Defense Access requires phishing-resistant MFA; accounts without it can lose Mythos.

**Not verified**
- No authenticated model catalog, no real provider turn, and no arm64 or macOS binary was run.
- Whether Claude Code before 2.1.354 ignores `sandbox.filesystem.ask` is inferred; the gate assumes it.
- `grok-4.7-build-fast` stays unconfirmed without a real login.

## Delivery

Merge, push, deploy and rollback are recorded in the project changelog (`project_changelog_search`, tag `cxx-1.1.20`) and in the coordinator's final report, because they happen after this commit.
