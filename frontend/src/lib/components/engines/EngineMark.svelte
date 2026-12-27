<script lang="ts">
  /**
   * An engine's own logo in the text ink, where a name stands beside it or a row repeats per engine.
   * Identity is the shape, not a colour: the persona colours stay with chart series and the graph.
   * Decorative by default; `labelled` names it when no text says the engine.
   */
  import { ENGINE_META, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import claude from "#lib/assets/engines/claude.svg?no-inline";
  import codex from "#lib/assets/engines/codex.svg?no-inline";
  import grok from "#lib/assets/engines/grok.svg?no-inline";
  import kimi from "#lib/assets/engines/kimi.svg?no-inline";

  type Props = { engine: Engine | string; labelled?: boolean; class?: string };
  let { engine, labelled = false, class: className }: Props = $props();

  const LOGOS: Record<Engine, string> = { codex, claude, grok, kimi };
  const logo = $derived(isEngine(engine) ? LOGOS[engine] : null);
  const label = $derived(isEngine(engine) ? ENGINE_META[engine].label : engine);
</script>

{#if logo}<span class={cn("inline-block h-4 w-4 shrink-0 bg-current", className)} style:mask="url({logo}) center / contain no-repeat" role={labelled ? "img" : undefined} aria-label={labelled ? label : undefined} aria-hidden={labelled ? undefined : "true"} title={labelled ? label : undefined}></span>{/if}
