<script lang="ts">
  /** One step, opened: what it is for, what came out, its checks and review, and for a reviewer the verdict. */
  import type { PlanComplaint, PlanStep } from "#lib/api/plans.ts";
  import { MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import WorkflowMarkdown from "#lib/components/workflows/WorkflowMarkdown.svelte";
  import PlanChecks from "./PlanChecks.svelte";
  import PlanComplaints from "./PlanComplaints.svelte";
  import PlanJournal from "./PlanJournal.svelte";
  import PlanReview, { type Verdict } from "./PlanReview.svelte";
  import { checksWords, reviewWords, shortSha } from "./plan-model.ts";

  /** `live`: work on the step can still go on, so it can wait and be judged; its row names the `agent` then. */
  type Props = { planId: string; step: PlanStep; live: boolean; agent: string | null; complaints: PlanComplaint[]; journalSeq: number; canReview: boolean };
  let { planId, step, live, agent, complaints, journalSeq, canReview }: Props = $props();

  const waits = $derived(live ? [...step.waiting_on.steps, ...step.waiting_on.decisions] : []);
  const shas = $derived(step.result?.shas ?? []);
  const checked = $derived((step.checks_summary?.total ?? 0) > 0);
  const judged = $derived(step.status === "review" || step.status === "accepted");
  let asked = $state<Verdict | null>(null);
</script>

<div class="space-y-4">
  <WorkflowMarkdown text={step.goal} />
  {#if step.blocked_reason}<p class="[overflow-wrap:anywhere]"><span class="text-muted-foreground">Blocked:</span> {step.blocked_reason.text}</p>{/if}
  {#if waits.length}<p class="text-body-sm text-muted-foreground">Waits for {waits.join(", ")}</p>{/if}
  {#if step.drop_reason}<p class="[overflow-wrap:anywhere]"><span class="text-muted-foreground">Reason:</span> {step.drop_reason}</p>{/if}
  {#if step.result?.summary || shas.length || step.branch || agent}
    <div>
      {#if step.result}<h3 class="section-label mb-1">Result</h3>{/if}
      {#if step.result?.summary}<WorkflowMarkdown text={step.result.summary} />{/if}
      <ul class="fact-line mt-1 gap-y-1 text-body-sm text-muted-foreground" aria-label="Agent, branch and commits">
        {#if agent}<li class="[overflow-wrap:anywhere]">Agent {agent}</li>{/if}
        {#if step.branch}<li class="break-all">Branch <span class="font-mono text-caption">{step.branch}</span></li>{/if}
        {#each shas as sha (sha)}<li class="flex items-center gap-1">Commit <span class="font-mono text-caption">{shortSha(sha)}</span><CopyButton value={sha} variant="ghost" size="icon" class="-my-1 h-7 w-7" aria-label={`Copy ${shortSha(sha)}`} /></li>{/each}
      </ul>
    </div>
  {/if}
  {#if checked || judged}
    <section aria-label={`Checks of ${step.step_key}`}>
      <h3 class="section-label mb-1">{checksWords(step.checks_summary)}</h3>
      {#if checked}<PlanChecks {planId} stepKey={step.step_key} />{/if}
    </section>
  {/if}
  {#if step.acceptance}
    <div>
      <h3 class="section-label mb-1">{reviewWords(step.acceptance)}, <Timestamp value={step.acceptance.at} /></h3>
      <WorkflowMarkdown text={step.acceptance.evidence} />
    </div>
  {/if}
  {#if complaints.length}
    <section aria-label={`Complaints of ${step.step_key}`}><h3 class="section-label mb-1">Complaints</h3><PlanComplaints {complaints} label={`Complaints about ${step.step_key}`} /></section>
  {/if}
  {#if canReview && live}
    <div class="flex flex-wrap items-center gap-2">
      {#if step.status === "review"}
        <Button size="sm" variant="outline" onclick={() => (asked = "accept")}>Accept</Button>
        <Button size="sm" variant="outline" onclick={() => (asked = "reject")}>Reject</Button>
      {/if}
      <Button size="sm" variant="ghost" class={step.status === "review" ? undefined : "-ml-2.5"} onclick={() => (asked = "decline")}>Decline step…</Button>
    </div>
  {/if}
  <MoreOptions label="Journal of this step"><PlanJournal {planId} step={step.step_key} {journalSeq} /></MoreOptions>
</div>

<PlanReview {planId} {step} bind:asked />
