<script lang="ts">
  /** What a decision can be decided to, with the recommended one said in place. */
  import type { PlanDecision } from "#lib/api/plans.ts";

  let { decision }: { decision: Pick<PlanDecision, "options" | "recommendation"> } = $props();
</script>

{#if decision.options.length}
  <ul class="list-disc space-y-0.5 pl-5" aria-label="Choices">
    {#each decision.options as option (option.id)}<li>{option.label}{#if decision.recommendation?.choice_id === option.id}<span class="text-muted-foreground">{", "}recommended{decision.recommendation.reason ? `: ${decision.recommendation.reason}` : ""}</span>{/if}</li>{/each}
  </ul>
{/if}
