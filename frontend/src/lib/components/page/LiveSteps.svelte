<script module lang="ts">
  export type LiveStepState = "pending" | "active" | "done" | "failed" | "skipped";
  export interface LiveStep {
    id: string;
    label: string;
    state: LiveStepState;
    detail?: string;
  }
</script>

<script lang="ts">
  /**
   * PLACEHOLDER, owned by `overhaul/live-steps`: that branch extracts the host
   * install timeline into this component. This minimal stand-in only lets the
   * board import (card #3 P7) build against the expected props until the
   * branches merge; take theirs in the add/add conflict.
   */
  let { steps, label }: { steps: readonly LiveStep[]; label: string } = $props();
  const WORDS: Record<LiveStepState, string> = { pending: "Waiting", active: "In progress", done: "Done", failed: "Failed", skipped: "Skipped" };
</script>

<ol class="space-y-1 rounded-md border p-3 text-body-sm" aria-label={label}>
  {#each steps as step (step.id)}
    <li class={step.state === "pending" || step.state === "skipped" ? "text-muted-foreground" : step.state === "failed" ? "text-destructive" : ""} data-state={step.state}>
      <span class="font-medium">{step.label}</span> · {WORDS[step.state]}{#if step.detail}<span class="block text-muted-foreground">{step.detail}</span>{/if}
    </li>
  {/each}
</ol>
