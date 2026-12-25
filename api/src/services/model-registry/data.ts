/**
 * THE fleet model registry: every Codex, Claude and Grok model the fleet knows,
 * defined once. Every list, effort table, tier, upgrade map, signed launch
 * catalog and admin picker derives from this file (docs/model-registry.md).
 *
 * Adding or changing a model: edit this file, run `npm run models:generate`
 * (frontend constants + docs tier table) and update the registry snapshot.
 * Native facts come from the CLI's own catalog, never from the provider API.
 */
import type { ModelEntry } from './types.js';

const CODEX_FULL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const CODEX_NO_ULTRA = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * Codex: `visibility == "list"` and not officially deprecated or retired in the
 * CLI's `models_cache.json`. `gpt-reserve` and `codex-auto-review` are hidden and
 * stay out. A catalog `upgrade` block without a `retirement_at` is only a
 * nudge, not a deprecation. GPT-5.6 Sol and Terra carry one WITH a date and a
 * named successor (`gpt-6.2-sol`, `gpt-6.1-terra`, retirement 2026-12-23T20:00Z;
 * first seen in the codex-cli 0.172.0 account catalog fetched 2026-11-27T21:38Z,
 * unchanged in the 0.173.0 account catalog fetched 2026-12-04T06:11Z). Public
 * since: https://learn.chatgpt.com/docs/models (read 2026-12-04) says Codex
 * removed both from the picker on 2026-12-02 and switches affected threads
 * from 2026-12-23. Officially deprecated, so they left the catalog and heal to
 * the successor (precedent: Sonnet 4.5). GPT-5.6 Luna has no upgrade block and
 * stays. The bundled catalog (models-manager/models.json, sha256 d50b6749…) is
 * identical in 0.172.0, 0.173.0 and 0.174.0. Efforts and defaults
 * verified against codex-cli 0.164.0's account catalog, 2026-10-26, and the
 * bundled 0.165.0 catalog, 2026-10-28. Not filtered on `supported_in_api`: the
 * gateway serves through `codex exec` under ChatGPT auth.
 */
export const CODEX_MODELS = [
  // Official model reference and native 0.170.0 account catalog observed
  // 2026-11-18: public/list, native low, all six persistent efforts. Older
  // Sol models remain active. CLI floor 0.166.0 by operator decision
  // 2026-11-29: the bundled Codex catalog's `minimal_client_version` for the
  // 6.2 models. GPT-5.6 Sol retires 2026-12-23 (see the header); it heals to
  // this model, per host only where the observed Codex meets that floor.
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', family: 'sol', tier: 3, status: 'active', efforts: CODEX_FULL, defaultEffort: 'low', minCliVersion: '0.166.0', upgradesFrom: ['gpt-5.6-sol'] },
  // gpt-5.5 was retired for ChatGPT sign-in on 2026-10-14 (the bundled 0.165.0
  // catalog still lists it for API-key sessions); it heals to GPT-6.1 Sol.
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', family: 'sol', tier: 3, status: 'active', efforts: CODEX_FULL, defaultEffort: 'low', upgradesFrom: ['gpt-5.5'] },
  // Native availability from CLI 0.159.0 (official models reference, 2026-10-26).
  // GPT-5.6 Terra retires 2026-12-23 (see the header); it heals to this model.
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', family: 'terra', tier: 2, status: 'active', efforts: CODEX_FULL, defaultEffort: 'low', minCliVersion: '0.159.0', upgradesFrom: ['gpt-5.6-terra'] },
  // UNVERIFIED (2026-10-29): operator report that Luna 6.1 is released. The id
  // follows the 6.1 Sol/Terra pattern, but the codex-cli 0.165.0 account catalog
  // fetched 2026-10-29T06:47Z and the 0.165.0 binary do not list it. Efforts and
  // default copy GPT-6 Luna; no CLI floor is invented. Gated until an account
  // catalog shows it: then drop `liveCatalogRequired` and confirm the efforts.
  // Still absent on 2026-12-04 (0.173.0 account catalog, bundled 0.174.0
  // catalog, public models page).
  { id: 'gpt-6.1-luna', label: 'GPT-6.1 Luna', family: 'luna', tier: 1, status: 'active', efforts: CODEX_NO_ULTRA, defaultEffort: 'medium', liveCatalogRequired: true },
  // Released 2026-12-11 (https://openai.com/index/introducing-gpt-6-3-astra/);
  // codex-cli 0.177.3's live account catalog, read 2026-12-12: public/list, no
  // upgrade block. Default `low`: the bundled 0.177.3 catalog; the account
  // catalog says `medium` (same split as GPT-6 Astra below, resolved the same way).
  // Floor 0.177.1 is measured, not copied: the bundled catalog states 0.177.0,
  // but the provider rejects this model from 0.175.0 and 0.177.0 ("not supported
  // when using Codex with a ChatGPT account") and answers 0.177.1 and 0.177.3.
  // The catalog's seventh effort `persistent` (turns of up to 24 hours) is left
  // out on purpose: it is chosen per session in Codex, not stored fleet-wide.
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', family: 'astra', tier: 5, status: 'active', efforts: CODEX_FULL, defaultEffort: 'low', minCliVersion: '0.177.1' },
  // https://learn.chatgpt.com/docs/models and codex-cli 0.169.0's live account
  // catalog, fetched 2026-11-18T06:34:51Z: public/list, native default low,
  // all six efforts; GPT-6 Astra remains active. Codex 0.166.0 floor: the bundled
  // codex-cli 0.172.0 catalog's minimal_client_version, same as GPT-6.2 Sol
  // (operator decision 2026-11-29, for consistency with Sol).
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', family: 'astra', tier: 5, status: 'active', efforts: CODEX_FULL, defaultEffort: 'low', minCliVersion: '0.166.0' },
  // Native catalog default is `medium`; `low` by operator decision 2026-10-28,
  // matching the 0.165.0 bundled catalog. Per-host and fleet overrides still win.
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', family: 'astra', tier: 5, status: 'active', efforts: CODEX_FULL, defaultEffort: 'low' },
  // https://learn.chatgpt.com/docs/models, verified 2026-10-26.
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', family: 'sol', tier: 3, status: 'active', efforts: CODEX_FULL, defaultEffort: 'medium', upgradesFrom: ['gpt-5.4'] },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', family: 'luna', tier: 1, status: 'active', efforts: CODEX_NO_ULTRA, defaultEffort: 'medium', upgradesFrom: ['gpt-5.4-mini'] },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', family: 'luna', tier: 1, status: 'active', efforts: CODEX_NO_ULTRA, defaultEffort: 'medium' },
] as const satisfies readonly ModelEntry[];

/** Fleet defaults for new Codex configs and OpenAI-compatible requests. */
export const CODEX_DEFAULT_MODEL = 'gpt-6-astra';
export const CODEX_DEFAULT_EFFORT = 'low';

/**
 * Retired Codex ids the catalog names no replacement for: they follow the
 * fleet default (the forced upgrade), not a fixed successor.
 * `gpt-5.3-codex-spark` left the catalog and binary in codex-cli 0.158.0; a
 * live call is rejected "not supported when using Codex with a ChatGPT account".
 */
export const CODEX_FORCED_UPGRADES_FROM = [
  'gpt-5.3-codex',
  'gpt-5.2',
  'gpt-5.2-codex',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'gpt-5.3-codex-spark',
] as const;

const CLAUDE_ADAPTIVE = ['low', 'medium', 'high', 'xhigh'] as const;
const CLAUDE_CAPPED = ['low', 'medium', 'high'] as const;
const CLAUDE_1M = { maxInputTokens: 1_000_000, maxTokens: 128_000 } as const;
const CLAUDE_200K = { maxInputTokens: 200_000, maxTokens: 64_000 } as const;

/**
 * Claude: public, non-deprecated models verified 2026-10-28 against the vendor
 * lifecycle table and Claude Code 2.1.312's first-party native catalog;
 * re-verified 2026-11-28 against Claude Code 2.1.332's native catalog (no
 * change besides Opus 4.5, deprecated 2026-11-23 and migrated to Opus 5.5),
 * and 2026-12-13 against Claude Code 2.1.346, the model-config page and the
 * lifecycle table (no change: ids, windows, efforts, defaults and CLI floors
 * all match; Haiku 4.5 is still active). 2026-12-22: Opus 5.6 and Sonnet 5.6 added
 * (see their entries); 5.5 stays active.
 *
 * Claude Mythos 5.2 and 5.1 are restricted-access models: Anthropic serves
 * them only to organizations verified in its Cyber Verification Program (CVP;
 * support.claude.com CVP article). Each is a gated entry (`entitlement:
 * 'mythos'`, services/model-entitlements.ts): offered only while an enabled
 * Claude account is marked `cvp_verified`, accepted for stored selections
 * either way. Verified 2026-12-20 against platform.claude.com/docs/en/models/
 * mythos-5-2/overview (and the 5.1 page: 1M context, 128K output, adaptive
 * thinking, Fable pricing) and the Claude Code 2.1.347 / 2.1.352 catalog,
 * which says "Claude Fable 5.2 and Claude Mythos 5.2 share the same
 * underlying model": efforts, defaults and `legacyUserEffort` mirror the Fable
 * counterpart. Claude Code 2.1.215 does not know the ids; 2.1.347 is the
 * earliest verified (earlier versions were not determined). `claude-mythos-5`
 * is not offered: the Models API of two CVP-verified organizations listed only
 * 5.2 and 5.1 and answered 404 for `claude-mythos-5` (2026-12-20).
 *
 * - efforts: persisted native levels (code.claude.com/docs/en/model-config,
 *   2026-10-28). Opus 4.5 / Haiku 4.5 have no native effort control; Opus and
 *   Sonnet 4.6 stop at `high` for persisted settings but accept session `max`.
 * - minCliVersion: native Claude Code availability, same source.
 * - legacyUserEffort: the pre-per-model top-level `effortLevel` still applies;
 *   Opus 5.5 and every release after it ignore it.
 * - upgradesFrom: the "Recommended replacement" column of
 *   platform.claude.com/docs/en/about-claude/model-deprecations (2026-10-28).
 */
export const CLAUDE_MODELS = [
  // Fable 5.2: public 2026-11-09, verified against Claude Code 2.1.322 and
  // code.claude.com/docs/en/model-config on 2026-11-10. Native default medium
  // differs from the API default high. Older Fable models remain active.
  { id: 'claude-fable-5-2', label: 'Fable 5.2', family: 'fable', tier: 5, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.321', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'fable' } },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', family: 'fable', tier: 5, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'high', minCliVersion: '2.1.257', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'fable' } },
  { id: 'claude-fable-5', label: 'Fable 5', family: 'fable', tier: 5, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'high', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'fable' } },
  // Mythos (CVP-gated, see the header): same underlying model as the Fable counterpart.
  { id: 'claude-mythos-5-2', label: 'Mythos 5.2', family: 'mythos', tier: 5, status: 'active', entitlement: 'mythos', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.347', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'mythos' } },
  { id: 'claude-mythos-5-1', label: 'Mythos 5.1', family: 'mythos', tier: 5, status: 'active', entitlement: 'mythos', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'high', minCliVersion: '2.1.347', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'mythos' } },
  {
    // Opus 5.6 and Sonnet 5.6: public 2026-12-21 (platform.claude.com/docs/en/models/opus-5-6/overview,
    // .../sonnet-5-6/overview; verified 2026-12-22). Same shape as 5.5: 1M window, 128K output,
    // adaptive thinking, API and native default `medium`, 5.5's prices. Claude Code 2.1.354 is the floor
    // (code.claude.com/docs/en/model-config) and the `opus` / `sonnet` aliases now resolve to them.
    // The deprecation table names them as the replacement of Opus 4.5 and Sonnet 4.5.
    id: 'claude-opus-5-6', label: 'Opus 5.6', family: 'opus', tier: 4, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.354', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'opus' },
    // Opus 4.5 deprecated 2026-11-23 (retirement 2027-01-22; Claude API notice: "claude-opus-5-6 or claude-opus-5-5").
    upgradesFrom: ['claude-opus-4-5-20251101', 'claude-opus-4-5'],
  },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', family: 'opus', tier: 4, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.280', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'opus' } },
  { id: 'claude-opus-5', label: 'Opus 5', family: 'opus', tier: 4, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'high', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'opus' } },
  {
    id: 'claude-opus-4-8', label: 'Opus 4.8', family: 'opus', tier: 4, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'high', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'opus' },
    upgradesFrom: ['claude-3-opus-20240229', 'claude-opus-4-20250514', 'claude-opus-4-1-20250805', 'claude-opus-4-1', 'claude-opus-4-0', 'claude-2.0', 'claude-2.1'],
  },
  // Sonnet 4.5 retired 2026-11-30; the deprecation table names claude-sonnet-5-6 as its replacement.
  { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', family: 'sonnet', tier: 3, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.354', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'sonnet' }, upgradesFrom: ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-5-latest'] },
  {
    id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', family: 'sonnet', tier: 3, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.284', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'sonnet' },
    upgradesFrom: [
      'claude-3-5-sonnet-20240620', 'claude-3-5-sonnet-20241022', 'claude-3-5-sonnet-latest', 'claude-sonnet-4-20250514',
      'claude-sonnet-4-0',
      'claude-3-7-sonnet-20250219', 'claude-3-7-sonnet', 'claude-3-5-sonnet', 'claude-3-7-sonnet-latest', 'claude-3-sonnet-20240229',
    ],
  },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', family: 'sonnet', tier: 3, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'high', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'sonnet' } },
  { id: 'claude-opus-4-7', label: 'Opus 4.7', family: 'opus', tier: 4, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'xhigh', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'opus' } },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', family: 'sonnet', tier: 3, status: 'active', efforts: CLAUDE_CAPPED, defaultEffort: 'high', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'sonnet' } },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', family: 'haiku', tier: 1, status: 'active', efforts: CLAUDE_ADAPTIVE, defaultEffort: 'medium', minCliVersion: '2.1.293', sessionEfforts: ['max'], api: { ...CLAUDE_1M, line: 'haiku' } },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', family: 'opus', tier: 4, status: 'active', efforts: CLAUDE_CAPPED, defaultEffort: 'high', sessionEfforts: ['max'], legacyUserEffort: true, api: { ...CLAUDE_1M, line: 'opus' } },
  {
    id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', family: 'haiku', tier: 1, status: 'active', efforts: [], defaultEffort: null, aliases: ['claude-haiku-4-5'], api: { ...CLAUDE_200K, line: 'haiku' },
    upgradesFrom: [
      'claude-3-haiku-20240307', 'claude-3-5-haiku-latest', 'claude-3-5-haiku', 'claude-3-5-haiku-20241022',
      'claude-1.0', 'claude-1.1', 'claude-1.2', 'claude-1.3', 'claude-instant-1.0', 'claude-instant-1.1', 'claude-instant-1.2',
    ],
  },
] as const satisfies readonly ModelEntry[];

export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-5';

const GROK_ADAPTIVE = ['low', 'medium', 'high', 'xhigh'] as const;

/**
 * Grok Build 1.0.46's subscription catalog, re-verified 2026-10-03 against the
 * live `cli-chat-proxy.grok.com/v1/models` listing and its `default_model`.
 * API-key catalog ids are separate. `grok-4.7-build-fast` is Grok 4.7 on faster
 * infrastructure (docs/model-tiers.md), so it shares 4.7's class. The offline
 * 1.0.92 fallback list is not a catalog; no authenticated catalog was available 2026-11-28.
 */
export const GROK_MODELS = [
  { id: 'grok-4.7', label: 'Grok 4.7', family: 'grok', tier: 2, status: 'active', efforts: GROK_ADAPTIVE, defaultEffort: 'high' },
  { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast', family: 'grok-build-fast', tier: 2, status: 'active', efforts: GROK_ADAPTIVE, defaultEffort: 'high' },
  { id: 'grok-4.6', label: 'Grok 4.6', family: 'grok', tier: 2, status: 'active', efforts: GROK_ADAPTIVE, defaultEffort: 'high' },
  { id: 'grok-4.5', label: 'Grok 4.5', family: 'grok', tier: 1, status: 'active', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
] as const satisfies readonly ModelEntry[];

export const GROK_DEFAULT_MODEL = 'grok-4.7';

/**
 * Kimi Code model contract, read 2026-12-25 from the official model table:
 * https://www.kimi.com/code/docs/en/kimi-code/models.html
 * K3.1 Pro and K3.2 Flash require thinking; Coding Highspeed has thinking but no
 * adjustable effort. Fleet defaults/tier assignments are policy, independent of
 * provider defaults and current account entitlement.
 *
 * K3.2 Flash (live 2026-12-21) is a subscription id. The Moonshot API platform calls
 * the model `kimi-k3.2-flash`, with other efforts, and does not serve it yet
 * (https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart.md). Its own family
 * keeps latest-only from replacing it with a Pro model or the other way round.
 *
 * K3 and K3 256K are retired here: Moonshot announced their end on the same page
 * (read 2026-12-09) and named K3.1 Pro as the move. The page now lists them as
 * "retiring soon" without a date. They left the catalog and heal to K3.1 Pro
 * (precedent: GPT-5.6 Sol/Terra). K3.1 Pro is the successor for `k3-256k` too: the
 * other 256K-window models are the older K2.x line, and K3.1 Pro accepts the 262144
 * window a healed K3 256K keeps (`KIMI_RETIRED_CONTEXT_WINDOWS`). K3.1 Pro always
 * thinks; a stored thinking-off control is resolved to its default effort by the
 * native CLI.
 */
export const KIMI_MODELS = [
  { id: 'k3.1-pro', label: 'K3.1 Pro', family: 'k3-1', tier: 3, status: 'active', efforts: ['low', 'high', 'max'], defaultEffort: 'max', kimiCapabilities: ['thinking', 'always_thinking', 'image_in', 'video_in', 'tool_use'], minCliVersion: '2.5.3', upgradesFrom: ['k3', 'k3-256k'] },
  { id: 'k3.1-pro-highspeed', label: 'K3.1 Pro HighSpeed', family: 'k3-1', tier: 3, status: 'active', efforts: ['low', 'high', 'max'], defaultEffort: 'max', kimiCapabilities: ['thinking', 'always_thinking', 'image_in', 'video_in', 'tool_use'], minCliVersion: '2.5.3' },
  { id: 'k3.2-flash', label: 'K3.2 Flash', family: 'k3-2-flash', tier: 2, status: 'active', efforts: ['low', 'high', 'max'], defaultEffort: 'high', kimiCapabilities: ['thinking', 'always_thinking', 'image_in', 'video_in', 'tool_use'], minCliVersion: '2.5.3' },
  { id: 'kimi-for-coding', label: 'Kimi for Coding', family: 'kimi', tier: 2, status: 'active', efforts: ['low', 'high', 'max'], defaultEffort: 'high', kimiCapabilities: ['thinking', 'image_in', 'video_in', 'tool_use'], minCliVersion: '2.5.3' },
  { id: 'kimi-for-coding-highspeed', label: 'Kimi for Coding HighSpeed', family: 'kimi', tier: 2, status: 'active', efforts: [], defaultEffort: null, kimiCapabilities: ['thinking', 'image_in', 'video_in', 'tool_use'], minCliVersion: '2.5.3' },
] as const satisfies readonly ModelEntry[];
export const KIMI_DEFAULT_MODEL = 'k3.1-pro';
