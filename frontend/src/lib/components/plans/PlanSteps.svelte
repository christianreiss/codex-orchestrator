<script lang="ts">
  /**
   * The step list: a `LiveSteps` progress timeline over the plan's steps, which
   * advances as `plan.changed` refreshes the plan (no reload), and below it one
   * `PlanStepRow` per step (an ordered list, never nested tables: INT-1). Which
   * rows are open is page state, so a live update never collapses what you read.
   */
  import { LiveSteps } from "#lib/components/page/index.ts";
  import type { PlanComplaint, PlanStep } from "#lib/api/plans.ts";
  import PlanStepRow from "./PlanStepRow.svelte";
  import { liveStep, orderedSteps } from "./plan-model.ts";

  type Props = { planId: string; steps: PlanStep[]; complaints: PlanComplaint[]; nameOf: (addressId: string) => string | null; planRevision: number; canReview: boolean; ready: boolean };
  let { planId, steps, complaints, nameOf, planRevision, canReview, ready }: Props = $props();
  const ordered = $derived(orderedSteps(steps));
  let expanded = $state<Record<string, boolean>>({});
</script>

{#if !ordered.length}
  <p class="text-body-sm text-muted-foreground">This plan has no steps yet.</p>
{:else}
  <div class="space-y-3">
    <LiveSteps steps={ordered.map(liveStep)} label="Plan progress" compact {ready} />
    <ol class="space-y-2" aria-label="Steps">
      {#each ordered as step (step.id)}
        <PlanStepRow {planId} {step} {complaints} {planRevision} {canReview} assigneeName={step.assignee ? (nameOf(step.assignee.address_id) ?? `Agent ${step.assignee.address_id.slice(0, 8)}`) : null} expanded={!!expanded[step.step_key]} onToggle={() => (expanded[step.step_key] = !expanded[step.step_key])} />
      {/each}
    </ol>
  </div>
{/if}
