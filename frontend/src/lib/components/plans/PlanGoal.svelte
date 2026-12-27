<script lang="ts">
  /** What the plan has to reach, and which of its criteria somebody has already assessed. */
  import Check from "@lucide/svelte/icons/check";
  import Circle from "@lucide/svelte/icons/circle";
  import X from "@lucide/svelte/icons/x";
  import type { PlanCriterion, PlanDetail } from "#lib/api/plans.ts";
  import OpenRow from "#lib/components/workflows/OpenRow.svelte";
  import WorkflowMarkdown from "#lib/components/workflows/WorkflowMarkdown.svelte";
  let { target }: { target: NonNullable<PlanDetail["target"]> } = $props();
</script>

{#snippet mark(criterion: PlanCriterion)}
  {#if criterion.assessment?.met}<Check class="mt-[0.1875rem] h-4 w-4 shrink-0 text-primary" aria-hidden="true" /><span class="sr-only">Met:</span>
  {:else if criterion.assessment}<X class="mt-[0.1875rem] h-4 w-4 shrink-0" aria-hidden="true" /><span class="sr-only">Not met:</span>
  {:else}<Circle class="mt-[0.1875rem] h-4 w-4 shrink-0 text-muted-foreground/60" aria-hidden="true" /><span class="sr-only">Not assessed yet:</span>{/if}
{/snippet}

<WorkflowMarkdown text={target.statement} />
{#if target.criteria.length}
  <ul class="mt-3" aria-label="Criteria">
    {#each target.criteria as criterion (criterion.id)}
      <li>
        {#if criterion.assessment?.evidence || criterion.verify}
          <OpenRow title={criterion.text} light bodyClass="pl-[1.625rem] pt-0">
            {#snippet leading()}{@render mark(criterion)}{/snippet}
            {#if criterion.assessment?.evidence}<p class="[overflow-wrap:anywhere]">{criterion.assessment.evidence}</p>{/if}
            {#if criterion.verify}<p class="text-muted-foreground [overflow-wrap:anywhere]">How to check: {criterion.verify}</p>{/if}
          </OpenRow>
        {:else}<div class="flex items-start gap-2.5 py-2 text-body">{@render mark(criterion)}<span class="min-w-0 [overflow-wrap:anywhere]">{criterion.text}</span></div>{/if}
      </li>
    {/each}
  </ul>
{/if}
