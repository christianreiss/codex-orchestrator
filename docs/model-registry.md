# Model registry

Every engine model the fleet knows (Codex, Claude, Grok, Kimi) is defined once, in
`api/src/services/model-registry/data.ts`. Everything that lists, validates,
tiers, upgrades or offers a model derives from it. Adding or changing a model is
an edit to that file plus `npm run models:generate` (from `api/`) and the
registry snapshot (`npx vitest run test/unit/services/model-registry.test.ts -u`).

## Claude Mythos, account-gated (2026-12-20)

`claude-mythos-5-2` and `claude-mythos-5-1` are active at Tier 5,
family `mythos`, with `entitlement: 'mythos'`. Anthropic serves them only to
organizations verified in its Cyber Verification Program
([CVP](https://support.claude.com/en/articles/14604842-cyber-verification-program);
[Mythos 5.2](https://platform.claude.com/docs/en/models/mythos-5-2/overview): "available only
to organizations verified through Anthropic's verification programs"). Each shares the
underlying model, limits (1M context, 128K output), adaptive thinking and price with its
Fable counterpart, so efforts, native defaults and `legacyUserEffort` mirror Fable 5.2
and 5.1. `claude-mythos-5` is not listed: the Models API of two CVP-verified organizations
named only 5.2 and 5.1 and answered 404 for it (2026-12-20). `minCliVersion: '2.1.347'` is the earliest Claude Code verified to carry the
ids (2.1.215 does not; versions between were not checked). An entry with `entitlement`
is accepted for stored selections but offered (pickers, fleet defaults, signed launch
catalog, Model Class Check, Fleet Advisor, `/anthropic/v1`) only while the gate is open:
at least one enabled Claude account is marked `cvp_verified` (set from each account's
model list by the server, the operator's switch as fallback;
`docs/interface-api.md` → *Claude model list: automatic CVP detection*)
(`api/src/services/model-entitlements.ts`, `docs/interface-clx.md` → *Mythos for
CVP-verified accounts*). It is never a latest-only target for another family, never the
Fleet Advisor's default, and while the gate is closed a stored selection renders as
`claude-fable-5-2` without being rewritten.

## Astra 6.3 (2026-12-12)

`gpt-6.3-astra` ([released 2026-12-11](https://openai.com/index/introducing-gpt-6-3-astra/))
is active at Tier 5 with default `low` and `low|medium|high|xhigh|max|ultra`. Its
`minCliVersion: '0.177.1'` is measured: the bundled 0.177.3 catalog says 0.177.0, which the
provider rejects. A stated `minimal_client_version` is therefore a lower bound; run one
`codex exec -m <id>` on that exact release before copying it. The native seventh effort
`persistent` is left out on purpose. See
[the Codex contract](interface-cdx.md#astra-63-model-support).

## GPT-6.2 Sol and Astra client floor (2026-11-29)

`gpt-6.2-sol` and `gpt-6.2-astra` carry `minCliVersion: '0.166.0'` (operator decision, Astra for consistency with Sol; the bundled
codex-cli 0.172.0 catalog's `minimal_client_version` for the 6.2 models). The floor
reaches host-scoped saves, the signed launch catalog (`min_cli_versions`) and the
wrapper's "run cdx update" check. A retired id heals to its successor per host only
when the host's observed Codex meets the successor's floor: below it, or with an
unreported version, the per-host render keeps the stored retired id
(`codexModelUpgradesForHost`, root, profiles and sidecars, native model keys and
the host model override). Host-blind normalization (admin reads, fleet saves) still
heals. See [the Codex contract](interface-cdx.md#gpt-62-sol-and-astra-client-floor-and-per-host-heal).

## Kimi K3.2 Flash (2026-12-25)

`k3.2-flash` (live 2026-12-21, [Kimi Code model page](https://www.kimi.com/code/docs/en/kimi-code/models.html))
is active at Tier 2 in its own family `k3-2-flash`, so the latest-only policy neither moves a Pro
selection to it nor replaces it. Efforts, window and the subscription/API-platform difference are in
[the Kimi contract](interface-ckx.md#k32-flash). `minCliVersion` is the fleet's Kimi floor like the other
entries; Moonshot names no client minimum. The fleet default stays `k3.1-pro`.

## Kimi K3 and K3 256K retired (2026-12-09)

The [Kimi Code model page](https://www.kimi.com/code/docs/en/kimi-code/models.html), read
2026-12-09, announced the end of `k3` and `k3-256k` in the Kimi Code Plan and named K3.1 Pro as the
move. The date it gave is withdrawn: the page, read 2026-12-25, says only "retiring soon".
Both entries left the registry and are `upgradesFrom` of `k3.1-pro`, the shape below. Kimi had no consumer of `upgradeMap` before: `normalizeKimiModel` now heals through
`KIMI_LEGACY_MODEL_UPGRADES`, and the latest-only policy includes it. A healed `k3-256k` keeps its
262,144 window unless one was stored. Tier overrides stored for the removed ids are ignored; the
K3 family left the tier table. See [the Kimi contract](interface-ckx.md#k3-and-k3-256k-retired).

## Opus 5.6 and Sonnet 5.6 (2026-12-22)

Public 2026-12-21 (platform.claude.com/docs/en/models/opus-5-6/overview and `.../sonnet-5-6/overview`,
read 2026-12-22): 1M window, 128K output, adaptive thinking, API default effort `medium`, same prices as
5.5 (Opus $4/$20, Sonnet $2/$10 per MTok), retirement not before 2027-12-21. Claude Code floor
**2.1.354** (code.claude.com/docs/en/model-config); `opus` / `sonnet` now resolve to them. Both are tier-placed
like their family (Opus 4, Sonnet 3) and become the family's latest-only target; 5.5 stays active. The deprecation
table names them as the replacement of Opus 4.5 and Sonnet 4.5, so `upgradesFrom` moved there (older Sonnet ids stay on
Sonnet 5.5). They are not in `REGISTERED_BEFORE_INHERITANCE`: an operator placement of 5.5 does not carry over
unless every older member shares it. Fleet defaults were not changed.

## Deprecations (2026-11-28)

GPT-5.6 Sol/Terra (retire 2026-12-23, first from one account's codex-cli 0.172.0 catalog;
public on learn.chatgpt.com/docs/models since 2026-12-02, read 2026-12-04) and
Opus 4.5 (retire 2027-01-22, Claude API notice) were removed as entries and listed in
`upgradesFrom` of `gpt-6.2-sol`, `gpt-6.1-terra` and `claude-opus-5-5`, the repo's
shape for retired ids. The map applies to stored selections, signed catalogs and the
emulated gateway; `source=upstream` forwards stay 1:1 (covered by
`test/integration/gateway-upstream/forward.test.ts`). Tier placements stored for removed
ids are ignored. No tier changes.

## Sol 6.2 (2026-11-18)

The [official model reference](https://learn.chatgpt.com/docs/models) and native
Codex 0.170.0 catalog observed on 2026-11-18 verify `gpt-6.2-sol`: active Tier 3,
native default `low`, persistent `low|medium|high|xhigh|max|ultra`. It has no
invented CLI floor, live-catalog gate or forced-upgrade sources. The existing
latest-family policy selects 6.2 only when enabled; older Sol choices and the
GPT-6 Astra fleet default remain. See [the Codex contract](interface-cdx.md#sol-62-model-support).

## Astra 6.2 (2026-11-18)

The official [model reference](https://learn.chatgpt.com/docs/models) and a fresh
Codex 0.169.0 account catalog list `gpt-6.2-astra` publicly. It is active at
Tier 5, with native default `low` and persistent `low|medium|high|xhigh|max|ultra`.
No minimum CLI version is asserted. The verified model is offered directly;
the optional latest-family policy resolves older Astra models to 6.2 without
rewriting stored selections. The fleet default remains `gpt-6-astra` at `low`,
and GPT-6 Astra stays active. See [the Codex contract](interface-cdx.md#astra-62-model-support).

## Fable 5.2 (2026-11-10)

The public native catalog adds `claude-fable-5-2`, minimum CLI 2.1.321,
Tier 5, default effort medium, persistent low/medium/high/xhigh, session-only max,
1M context and 128K output. Its user `effortLevel` is ignored;
the per-model key applies. The optional latest-family policy
tracks 5.2; active Fable 5/5.1 remain selectable and no default is changed.
See [the source and behavior contract](interface-clx.md#fable-52-model-support).

## Inventory (2026-10-29, before the registry)

`grep -rIl -E "gpt-6-luna|gpt-6\.1-terra|gpt-6\.1-sol"` hit ~60 files. Classified:

**(a) Registry data, hand-maintained in several places**

| Where | What |
| --- | --- |
| `api/src/services/config-normalizer.ts` | `SUPPORTED_MODELS` (Codex list and order) |
| `api/src/services/codex-model-capabilities.ts` | Codex persisted efforts, native default efforts, CLI floors |
| `api/src/services/codex-model-upgrades.ts` | fleet default model/effort, retired-id upgrade map |
| `api/src/services/claude-models.ts` | Claude list, retired/alias upgrades, display names, token limits, API `line`, efforts, defaults, CLI floors |
| `api/src/services/claude-effort.ts` | Claude session-only `max` set, legacy top-level `effortLevel` set |
| `api/src/services/grok-models.ts` | Grok list, efforts, defaults |
| `api/src/services/kimi-models.ts` | Kimi Code list, efforts, defaults |
| `api/src/services/model-tiers.ts` | Codex/Claude family tiers, Grok per-id tiers |
| `frontend/src/lib/constants/models.ts` | picker labels and ids for all four engines (comment "keep in lock-step") |
| `HostExceptions.svelte`, now `frontend/src/lib/components/hosts/detail/HostEngineRow.svelte` | Terra `0.159.0` floor and Grok 4.5 effort fallbacks |
| `wrappers/cxx/internal/config/model_version.go` | Terra and Claude CLI floors |
| `docs/model-tiers.md` | tier table |

**(b) Derived views (already computed from (a), now computed from the registry)**

`model-defaults.ts` (admin catalog, signed `model_catalog` via `modelLaunchCatalog`),
`model-policy.ts` (latest-family policy), `openai-models.ts` (`/v1/models`),
`host-agents.ts` / `advisor.ts` / `managed-agents-features.ts` (Model Class Check
table), `codex-model-support.ts` (floor checks), `wrapper-config.ts` (signed config),
the launchpad menu (`wrappers/cxx/internal/launchpad`, reads the signed catalog).

**(c) Legitimate fixtures and history (left as they are)**

API/Go/e2e tests that pin concrete ids, `wrappers/testdata/host-*.json`
(regenerated, never hand-edited),
CHANGELOG, the runner's Codex pin notes (`runner/*`, `docs/auth-runner.md`),
`api/scripts/verify-gateway-matrix.ts` (a probe target), and dated prose in
`docs/interface-cdx.md` / `docs/OVERVIEW.md` / `docs/model-tiers.md`.

**Deliberately outside the registry**

| Where | Why |
| --- | --- |
| `wrappers/cxx/internal/claude/user_settings.go` (5.5 models ignore top-level `effortLevel`) | wrapper-local read of native settings; mirrors registry `legacyUserEffort`. Outside this change's Go scope. |
| `wrappers/cxx/internal/codex/lane.go` (`normal` lane → `gpt-6-astra`) | lane fallback; outside scope |
| `wrappers/cxx/internal/app/grok/startup.go` (Grok default model/effort) | boot-card display fallback when no config names a model; outside scope |
| `wrappers/cxx/internal/config/model_version.go` legacy floors | frozen fallback for signed configs that predate `model_catalog.min_cli_versions`; new floors travel only in the signed config |
| `wrappers/cxx/cmd/terminal-preview` | dev tool with an illustrative menu, not a catalog |
| `wrappers/cxx/internal/launchpad/mythos.go` `isMythosModel` (the word `mythos` in a Claude id) | a signed catalog entry carries no family or entitlement; mirrors the server's `modelEntitlement` so the launchpad can put Mythos in Fable's place |
| `api/src/services/git-director.ts` `GIT_DIRECTOR_DEFAULT_MODEL` | a feature setting default, not catalog data |
| Grok context windows (`grok-models.ts`) | engine-wide, not per model |

Grok is not runtime-dynamic in this repository: `GROK_SUPPORTED_MODELS` was a
static list verified against the native subscription catalog. It is registered
like the others; the `grok_default_model` gateway setting is unchanged.

## Design

- `model-registry/data.ts` — plain typed data, one array per engine, in canonical
  (picker) order, plus the fleet defaults.
  Entry: `id`, `label`, `family`, `tier` (default 1-5; the operator's placements win, `docs/model-tiers.md`), `efforts`,
  `defaultEffort`, `status` (`active` | `deprecated` | `retired`), optional
  `minCliVersion`, `upgradesFrom` (retired ids that heal to this one), `aliases`
  (active spellings that canonicalize without changing model), and capability
  flags that used to be special-cased by name: `sessionEfforts` (Claude `max`),
  `legacyUserEffort`, `api` (Claude gateway limits),
  `liveCatalogRequired` and `entitlement`.
- `model-registry/index.ts` — read-only queries (`registryModels`, `acceptedModelIds`,
  `offeredModelIds`, `upgradeMap`, `familyTiers`, …);
  `render.ts` renders the out-of-process views. The old modules keep their exported names
  (`SUPPORTED_MODELS`, `MODEL_REASONING_EFFORTS`, `LEGACY_MODEL_UPGRADES`, …) as
  derived views, so call sites did not move.
- `status`: `active` is offered everywhere; `deprecated` is still accepted
  (normalization, efforts) but no longer offered; `retired` ids are not accepted
  and must be some successor's `upgradesFrom`.
- `liveCatalogRequired`: a model whose provider id is not yet verified against an
  account catalog. It is accepted for explicit authoring, but it is not a
  family-latest target (latest-only policy never rewrites to it), not in
  `/v1/models`, not in the Model Class Check table (which lists the policy's
  `latest_models`), and not in the signed `model_catalog.models`. The admin
  catalog marks it `live_catalog_required: true` and the pickers label it
  "(unverified)". It travels in the additive `model_catalog.live_catalog_models`,
  which older wrappers ignore; the launchpad offers it only when the local native
  catalog (`$CODEX_HOME/models_cache.json`) lists the id, and hides it when that
  cache is missing or unreadable. Removing the flag after verification is the
  whole promotion.
- `entitlement`: an account-gated model (today `mythos`). Accepted for stored
  selections, offered only while an enabled account opens the entitlement
  (`buildModelPolicy(engine, latestOnly, entitlements)`, `offeredModelIds(engine,
  entitlements)`; static views pass none), never a latest-only target of another
  family, and rendered as its fallback (`gatedModelFallback`, Mythos →
  `claude-fable-5-2`) while closed. The generated frontend options carry
  `gate: 'mythos'` and the console filters them by the `entitlements` that
  `GET /admin/model-defaults/claude` reports.
- Signed config: `model_catalog.min_cli_versions` (additive) carries every known
  floor, including models the server omitted for an old native CLI, so the
  wrapper no longer needs model names to explain an unavailable selection. The
  Go literals remain only as the fallback for configs without that map.
- Frontend: **generated**, not fetched. `frontend/src/lib/constants/models.generated.ts`
  is written by `api/scripts/generate-model-views.ts` (`npm run models:generate`);
  `models.ts` re-exports it and keeps the sentinels and non-model lists (hooks,
  permission modes, colors, the effort vocabulary). Serving the catalog through an
  API was declined: a dozen components and the e2e
  specs use the lists synchronously at module scope, the host-detail and
  quick-defaults pickers need them before (and without) a query resolving, and
  `GET /admin/model-defaults/:engine` already serves per-model efforts and floors
  where a live answer matters. The contract test
  `api/test/unit/contract/frontend-model-registry.test.ts` fails on drift.
- `docs/model-tiers.md` tier table is rendered by the same script between
  markers; the test fails on drift.

## How to add a model

1. Add an entry to the engine's array in `api/src/services/model-registry/data.ts`
   at its picker position, with the evidence (catalog, version, date) in a comment.
   Copy efforts and default from the native catalog, not from the provider API.
2. If its id is not yet seen in a real account catalog, set
   `liveCatalogRequired: true`. Remove it once verified.
3. If it replaces retired ids, list them in its `upgradesFrom` (this rewrites stored
   selections fleet-wide on next render, except per host where the observed Codex is
   below the successor's `minCliVersion`; say so in the changelog). A new verified
   member of a family also becomes that family's latest-only target: with
   latest-only on, older members resolve to it.
4. `cd api && npm run models:generate` (frontend constants + tier table), then
   `npx vitest run test/unit/services/model-registry.test.ts -u`, review the
   snapshot diff, and regenerate the signed fixtures:
   `UPDATE_GOLDEN=1 npx vitest run test/unit/contract/wrapper-config-golden.test.ts`,
   then adjust the catalog expectations in `assertGoldenCatalog`
   (`wrappers/cxx/internal/config/golden_test.go`) if the signed shape changed.
5. Run the API unit tier, `frontend` `npm run check`, and the Go tests.
