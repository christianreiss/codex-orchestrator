<script lang="ts">
  /** Everything that shapes the document, most used first: how agents behave, the operator's own words, the parts, and last how the text is made. */
  import { MoreOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import CustomInstructions from "./CustomInstructions.svelte";
  import RulesBehaviour from "./RulesBehaviour.svelte";
  import RulesParts from "./RulesParts.svelte";
  import { GENERATION_MODES, type RulesDocState } from "./rules-doc.svelte";
  import type { RulesPostureState } from "./rules-posture.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";

  type Props = { doc: RulesDocState; posture: RulesPostureState; preview: RulesPreviewState; readonly?: boolean; onShow: (key: string) => void };
  let { doc, posture, preview, readonly = false, onShow }: Props = $props();
  const mode = $derived(GENERATION_MODES.find((entry) => entry.id === doc.generationMode));
</script>

<div class="space-y-7">
  <RulesBehaviour {posture} {preview} {readonly} />
  {#if doc.builderMode}
    <CustomInstructions {doc} {preview} {readonly} />
    <RulesParts {doc} {preview} {readonly} {onShow} />
  {/if}
  <MoreOptions label="Document generation mode" summary={mode?.label} reveal>
    <SegmentedControl label="AGENTS.md generation" options={GENERATION_MODES.map(({ id, label }) => ({ value: id, label }))} value={doc.generationMode} disabled={readonly || doc.modePending} onChange={(next) => doc.setGenerationMode(next)} />
    <p class="text-body-sm text-muted-foreground">{mode?.hint} Applies to the whole fleet at once.</p>
  </MoreOptions>
</div>
