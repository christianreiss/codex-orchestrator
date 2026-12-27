<script lang="ts">
  /** One fact of the Overview's Fleet panel: its name left, the value right, a bar or a line of words under both. */
  import type { Snippet } from "svelte";
  type Props = { label: string; testId: string; state?: string; id?: string; action?: Snippet; extra?: Snippet; children: Snippet };
  let { label, testId, state, id, action, extra, children }: Props = $props();
</script>

<!-- The name keeps its longest word whole: with large text the value goes below it. -->
<div {id} class="flex scroll-mt-20 flex-wrap items-center gap-x-4 px-4 py-3" data-testid={testId} data-state={state}>
  <dt class="max-w-full flex-1 text-body text-muted-foreground">{label}</dt>
  <dd class="ml-auto flex min-h-6 items-center gap-1 text-body font-semibold tabular-nums" data-testid="figure-value">{@render children()}{@render action?.()}</dd>
  {@render extra?.()}
</div>
