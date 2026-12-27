<script lang="ts">
  /** Complaints about accepted steps: what was wrong and what became of it. Plain words, never a warning (C1). */
  import type { PlanComplaint } from "#lib/api/plans.ts";
  let { complaints, label }: { complaints: PlanComplaint[]; label: string } = $props();
  const STATE: Record<PlanComplaint["state"], string> = { open: "Open", resolved: "Resolved", rejected: "Rejected" };
</script>

<ul class="divide-y text-body" aria-label={label}>
  {#each complaints as complaint (complaint.id)}
    <li class="py-2 first:pt-0">
      <p class="[overflow-wrap:anywhere]">{complaint.text}</p>
      <p class="fact-line text-body-sm text-muted-foreground">
        <span>{STATE[complaint.state] ?? complaint.state}</span>
        {#if complaint.step_key}<span>Step {complaint.step_key}</span>{/if}
        {#if complaint.follow_up_step_key}<span>Follow-up {complaint.follow_up_step_key}</span>{/if}
        <span><span class="font-mono text-caption">{complaint.complaint_key}</span></span>
      </p>
      {#if complaint.resolution}<p class="text-body-sm [overflow-wrap:anywhere]">{complaint.resolution}</p>{/if}
    </li>
  {/each}
</ul>
