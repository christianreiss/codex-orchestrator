# Fleet model capability classes

## Current table — operator ruling 2026-10-28 (five tiers)

<!-- BEGIN GENERATED: model tier table (npm run models:generate) -->
| Tier | Models | Class |
| --- | --- | --- |
| 5 | Astra, Fable, Mythos | Frontier reasoning, exceptional complexity |
| 4 | Opus | Advanced reasoning, architecture, complex engineering |
| 3 | Sol, Sonnet, K3-1 | Strong autonomous engineering, complex implementation |
| 2 | Terra, Grok 4.7, Grok 4.7 Fast, Grok 4.6, K3-2-flash, Kimi | Routine to moderately complex tasks |
| 1 | Luna, Haiku, Grok 4.5 | Simple, bounded tasks |
<!-- END GENERATED: model tier table -->

The table is rendered from the fleet model registry
(`api/src/services/model-registry/data.ts`, see `docs/model-registry.md`): each
model's `tier` is its **default**, and `npm run models:generate` rewrites the
block above. Codex and Claude rows name families, Grok rows exact models.

## Operator placements (admin console, 2026-11-26)

Settings → Agents → Model tiers lets the operator drag models between the five tiers
(or move them with a per-model control). Only deviations from the registry default are
stored (`versions.model_tier_overrides`, `GET/POST /admin/model-tiers` in
`docs/interface-api.md`), and they win over the registry everywhere tiers are read:
the Model Class Check table and configured-model line, Subagent Model Selection, the
Fleet Advisor's tiers and strongest model, and the launch picker's order. The five
levels and their typical work stay fixed; the two-tier stop rule is unchanged. A
registry update still sets the default of a new model; a placement of a model that is
retired later is ignored. When a family is split by a placement (for example only Opus
5.5 moved), an unknown id of that family such as the CLI's bare `opus` resolves to the
family's newest member. Engine-maintenance runs keep registry tiers current and leave
the operator's placements alone.

### A model added later inherits the family's placement (2026-12-13, 0.9.255)

A Codex or Claude model that enters the registry after 0.9.255 and has no placement of its
own takes the tier of the older members of its family. "Family" is the registry's `family`
field (Grok's and Kimi's families mix generations and keep exact-id tiers). Members are listed
newest first, so a model's older members are the ones after it in the registry. A placed
older member counts at its placement; an unplaced member registered at 0.9.255 counts at the
tier it keeps (its registry tier), as if that tier had been pinned; an unplaced member added
later does not count. The model inherits when at least one older member is placed and every
counted older member has the same tier; the closest of them is shown as the source. Mixed
tiers, or no placed older member, leave the registry default. A placement of the model itself
always wins, including a pin back to its registry tier.

Every Codex and Claude model registered at 0.9.255 keeps the tier it had before: its own
placement, else its registry tier (`REGISTERED_BEFORE_INHERITANCE` in
`api/src/services/model-tiers.ts`, never extended). The console used to drop placements
equal to the registry tier, so the stored placements cannot tell "left at the default on
purpose" from "never looked at"; inheriting into existing models would re-tier them at
deploy, for example every newer Opus after the operator moved only an old one. The list is
fixed in code, so the result does not depend on when the release is deployed or when a
placement is made. GPT-6.3 Astra is one of these models: with older Astras placed at Tier 4
it stays at Tier 5 until the operator places it. Likewise, an operator who moved only an old
Opus keeps every current Opus at Tier 4, and a later Opus stays at its registry tier too,
because the family's counted tiers are mixed.

Example: `gpt-6-astra`, `gpt-6.2-astra` and `gpt-6.3-astra` placed at Tier 4, then a later
Astra (registry Tier 5) is added: it counts as Tier 4 in the Model Class Check, Subagent
Model Selection and the advisor, and the console shows it as inherited from GPT-6.3 Astra.
With only the two older Astras placed, GPT-6.3 Astra counts at Tier 5 and the later Astra
keeps its registry tier. A save from the
console leaves an unmoved inherited model out of the stored placements, so it keeps
following its family; a placement equal to the registry tier is stored only as such a pin.

The operator set this table after a seven-agent fleet review (4 Codex, 3 Claude) had first put Sonnet,
Opus and Sol together in Tier 3: that flattened three models nobody considers equal. It is a judgment
of routing, not a benchmark result; no head-to-head Sonnet 5.5 / Opus 5.5 / Sol data was available.
It overrides the Grok placements and the Tier 4 family mappings recorded below, which stay as the
history of how the table got here. The Model Class Check rule keeps its two-tier stop: a model stops
on work two or more tiers above it, so Sonnet and Sol stop on Tier 5 work, Opus never stops (Tier 5 is
one above), and Terra and the Grok 2s stop from Tier 4. Read-only scouting takes the tier of the decisions
it feeds, and security or irreversibility sets verification and authorization separately from the tier.
The advisor's "strongest" model is the first model of the highest populated tier.

The same section carries a one-line session greeting rule: a new session's first reply opens with
`Hey, ich bin <launch name> von <vendor> und bin ein <model family> (Tier <n>).` in the operator's
language. The vendor is fixed per engine (`ENGINE_VENDOR` in `api/src/services/model-tiers.ts`), name,
model and tier come from the session's own launch identity and model. It is guidance, not enforcement,
and it follows the Model Class Check switch.

## K3.2 Flash addition (2026-12-25)

`k3.2-flash`: unlisted → Tier 2, beside Kimi for Coding. Moonshot
[positions it](https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart.md) for
everyday, high-frequency work at $0.30/$1.20 per million tokens and names K3.1 Pro
(Tier 3) as the stronger choice for complex planning and review. All other tiers and
every operator placement remain unchanged.

## Astra 6.3 addition (2026-12-12)

`gpt-6.3-astra`: unlisted → Tier 5, matching its active Astra family. The
[provider release](https://openai.com/index/introducing-gpt-6-3-astra/) positions it as
the flagship at GPT-6.2 Astra's API prices. It was registered before family inheritance
(0.9.255), so an operator's placement of the older Astra ids does not carry over to it;
place it directly. All other tiers remain unchanged.

## Sol 6.2 addition (2026-11-18)

`gpt-6.2-sol`: unlisted → Tier 3, retaining the Sol family's routing class.
The [provider release](https://openai.com/index/introducing-gpt-6-2-astra-sol/)
positions Sol for efficient everyday engineering and keeps GPT-6.1 Sol API
pricing. This supports the existing family class rather than a fleet-wide
retiering. All previous model tiers remain unchanged.

## Astra 6.2 addition (2026-11-18)

`gpt-6.2-astra`: unlisted → Tier 5, matching its active Astra family.
The current [official model reference](https://learn.chatgpt.com/docs/models)
positions it for demanding end-to-end tasks and sustained reasoning. The
verified Codex 0.169.0 account catalog establishes its selectable identity;
the existing family placement is the fleet's routing judgment. Other models
retain their tiers; serving access and reasoning effort remain separate.

## Fable 5.2 addition (2026-11-10)

`claude-fable-5-2`: unlisted → Tier 5, matching its active Fable family.
The [provider's release specifications](https://platform.claude.com/docs/en/models/fable-5-2/overview)
position it for demanding reasoning, extended autonomous sessions and multistep
research, with the same 1M context / 128K output envelope as the current frontier
family. This supports retaining the existing family class rather than
reclassifying other engines. Codex, Grok and older Claude model tiers are
unchanged; efforts, latency modes and provider access remain separate controls.

---

History. Reviewed **2026-10-26** for the engine-maintenance run. Classes are the fleet's
task-routing judgment, not provider-certified ratings or an account-access claim.
They group capability across providers. Reasoning effort and serving speed remain
separate controls; a faster serving variant does not imply a weaker model.

## Grok corrections (2026-10-26, superseded 2026-10-28)

Tier numbers in this section and the next are the superseded four-tier values.

| Model | Previous → current | Evidence and decision |
| --- | --- | --- |
| `grok-4.7` | 2 → 3 | Current coding and longer-task positioning, with engineering results comparable to the fleet's Sol class, supports cross-cutting engineering work. Mixed benchmark results do not justify Tier 4. |
| `grok-4.7-build-fast` | 1 → 3 | The native subscription model name is Grok 4.7 Fast. The provider identifies it as the same model on faster infrastructure, available in Build and Cursor. It therefore shares the standard variant's capability class. |
| `grok-4.6` | 1 → 2 | The provider describes sustained codebase work and application implementation; current comparative engineering results support feature work beyond mechanical edits. Tier 2 is a conservative placement. |
| `grok-4.5` | 1 → 2 | Its original engineering evaluations and application-building scope also exceed mechanical work. The current comparison retains substantial engineering capability; age alone is not evidence for Tier 1. |

Sources opened on the review date:

- [Grok 4.7 developer guide](https://docs.x.ai/developers/grok-4-7), updated
  2026-10-10, explicitly connects the standard and Fast variants and their Build scope.
- [Grok 4.7 announcement](https://x.ai/news/grok-4-7), 2026-09-21: CursorBench
  4.0 is 46.3% for 4.7 versus 41.7% for GPT-5.6 Sol; DeepSWE 1.1 is 71.0%
  versus 72.7%; Terminal-Bench 4.0 is 37.6% versus 37.3% and Fable 5.1's 57.9%.
  Different effort/harness conditions limit direct ranking. These mixed results
  support a conservative engineering class rather than a universal superiority claim.
- [Grok 4.6 announcement](https://x.ai/news/grok-4-6), 2026-08-12, describes
  longer agent trajectories and complete application work. Its reported engineering
  results and the newer 4.7 comparison support Tier 2.
- [Grok 4.5 announcement](https://x.ai/news/grok-4-5), 2026-07-16, includes
  multi-step engineering and end-to-end applications. The native model's age and
  low serving price do not reduce that scope to mechanical edits.

Exact Fast identity is corroborated by the existing native subscription catalog:
`grok-4.7-build-fast` has display name `Grok 4.7 Fast`, system-prompt label
`Grok 4.7`, and origin `https://cli-chat-proxy.grok.com/v1/models`.
That cached identity was fetched on 2026-10-03 using native 1.0.46; its SHA256 is
`d0452b3feb21351e10248dd4404ae647c98b61281065303e589ea8a99c7f3087`.
It corroborates naming, not current entitlement or current subscription capabilities.
The current official guide supplies the same-model relationship. Public API efforts
are not copied into the subscription catalog by this review.

## Sonnet 2 → 3 (2026-10-28, interim step before the five-tier ruling)

A seven-agent fleet review (4 Codex, 3 Claude) with the operator's report that Sonnet and Sol are
the daily drivers moved the Sonnet family from Tier 2 to Tier 3, beside Opus, Sol and Grok 4.7.
Opus stays at 3 and Terra at 2; Tier 4 stays for exceptional open-ended work, and the advisor still
picks the last row as its strongest model. This is operational evidence, not a benchmark: no
head-to-head Sonnet 5.5 / Opus 5.5 / Sol results were available, and provider pages only position
the families. The mechanical argument is stronger than the capability one: at Tier 2 a Sonnet session
stopped on every Tier 4 assignment while Sol, doing the same work, proceeded.

Rule changes in the same review: the "whole-stack cleanup, including `scout and prepare`, is Tier 4
even read-only" shortcut is gone; the tier follows the judgment the work needs. Security and
irreversibility set verification and authorization separately from the tier. The two-tier stop is
kept (it is operator policy), but with Sonnet, Sol and Opus at 3 only Tier 1-2 models can reach it.
Dropping it altogether was proposed and left as an operator decision.

## Retained family classes

Codex was Luna 1, Terra 2, Sol 3 and Astra 4 (Astra is now 5). Current
[model selection guidance](https://learn.chatgpt.com/docs/model-selection) and
[model documentation](https://learn.chatgpt.com/docs/models) distinguish focused
repeatable work, efficient everyday work, complex technical work and the most
demanding end-to-end reasoning. `gpt-6.1-terra` inherits the Terra class when its
separate catalog addition lands; this review does not alter its capability metadata.

Claude was Haiku 1, Sonnet 3, Opus 3 and Fable 4 (Opus is now 4, Fable 5). The current
[provider overview](https://platform.claude.com/docs/en/models/overview) positions
Haiku for latency-sensitive volume, Sonnet for balanced speed and intelligence,
Opus for sustained agentic coding, and Fable for demanding long-horizon reasoning.


The registry tiers (`api/src/services/model-registry/data.ts`, read through
`api/src/services/model-tiers.ts`) drive managed Agents previews, available-model
recommendations and launch sorting. Tests require every registered model to
resolve to its class, preserve the task definitions, and render the shared table
through each engine's actual preview service.
