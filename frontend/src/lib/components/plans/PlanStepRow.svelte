<script lang="ts">
  /**
   * One step: key, title, state word, assignee, branch, result SHAs, checks and
   * review in one line group; expanding shows the goal, checks, complaints and
   * the step's journal lines. Operator actions (plans.review): Accept or Reject a
   * step in review, Decline any open step. Failed checks and open complaints are
   * plain words (C1).
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import CopyButton from "#lib/components/ui/copy-button/copy-button.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { plansApi, type PlanComplaint, type PlanStep } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import PlanChecks from "./PlanChecks.svelte";
  import PlanJournal from "./PlanJournal.svelte";
  import { planWrite } from "./plans-actions.ts";
  import { checksWords, reviewWords, shortSha, stepWord, TERMINAL_STEPS } from "./plan-model.ts";

  type Props = { planId: string; step: PlanStep; complaints: PlanComplaint[]; assigneeName: string | null; planRevision: number; canReview: boolean; expanded: boolean; onToggle: () => void };
  let { planId, step, complaints, assigneeName, planRevision, canReview, expanded, onToggle }: Props = $props();

  const qc = useQueryClient();
  const shas = $derived(step.result?.shas ?? []);
  const open = $derived(!TERMINAL_STEPS.has(step.status));
  const mine = $derived(complaints.filter((complaint) => complaint.step_key === step.step_key));
  const review = $derived(reviewWords(step.acceptance));

  type Action = "accept" | "reject" | "decline";
  let action = $state<Action | null>(null);
  let dialogOpen = $state(false);
  let text = $state("");
  let requestId = $state<string | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);

  function start(next: Action) {
    action = next;
    text = "";
    requestId = null;
    error = null;
    dialogOpen = true;
  }
  const copy = $derived(
    action === "accept"
      ? { title: `Accept ${step.step_key}`, confirm: `Accept ${step.step_key}`, label: "Evidence", description: "Records your acceptance (human review) and lets steps that wait for it start." }
      : action === "reject"
        ? { title: `Reject ${step.step_key}`, confirm: `Reject ${step.step_key}`, label: "What is wrong", description: "The step is reopened for the agent with your reason." }
        : { title: `Decline ${step.step_key}`, confirm: `Decline ${step.step_key}`, label: "Reason", description: "Ends the step for good and ends its claim and hand-offs. Steps that depend on it stay blocked." },
  );
  async function submit() {
    if (!action || !text.trim()) return;
    requestId ??= newRequestId();
    busy = true;
    error = null;
    const kind = action;
    const result = await planWrite(() =>
      kind === "decline"
        ? plansApi.decline(planId, step.step_key, { request_id: requestId!, expected_revision: step.revision, reason: text.trim() })
        : plansApi.review(planId, step.step_key, { request_id: requestId!, expected_revision: step.revision, verdict: kind === "accept" ? "accept" : "reject", evidence: text.trim() }),
    );
    busy = false;
    if (result.ok) {
      dialogOpen = false;
      requestId = null;
      await Promise.all([qc.invalidateQueries({ queryKey: ["plan"] }), qc.invalidateQueries({ queryKey: ["plans"] })]);
    } else {
      error = result.uncertain ? `${result.message} Try again: the same request is sent, so it cannot apply twice.` : result.message;
      if (result.code === "plan_revision_conflict") void qc.invalidateQueries({ queryKey: ["plan", planId] });
    }
  }
</script>

<li class="rounded-md border" data-step={step.step_key} data-status={step.status}>
  <div class="flex flex-wrap items-start gap-2 p-3">
    <button type="button" class="flex min-h-9 min-w-0 flex-1 basis-60 items-start gap-2 rounded text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={expanded} aria-controls={`step-${step.step_key}`} onclick={onToggle}>
      {#if expanded}<ChevronDown class="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />{:else}<ChevronRight class="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />{/if}
      <span class="min-w-0">
        <span class="flex flex-wrap items-baseline gap-x-2">
          <span class="font-mono text-body-sm">{step.step_key}</span>
          <span class="font-medium [overflow-wrap:anywhere]">{step.title}</span>
          <span class="text-body-sm" data-testid="step-status">{stepWord(step)}</span>
        </span>
        <span class="mt-0.5 flex flex-wrap gap-x-3 text-body-sm text-muted-foreground">
          {#if assigneeName}<span>{assigneeName}</span>{/if}
          {#if step.branch}<span class="break-all font-mono text-caption">{step.branch}</span>{/if}
          {#if shas.length}<span class="break-all font-mono text-caption">{shas.map(shortSha).join(", ")}</span>{/if}
          <span>{checksWords(step.checks_summary)}</span>
          {#if review}<span>{review}</span>{/if}
          {#if mine.some((complaint) => complaint.state === "open")}<span>{mine.filter((complaint) => complaint.state === "open").length} open {mine.filter((complaint) => complaint.state === "open").length === 1 ? "complaint" : "complaints"}</span>{/if}
        </span>
      </span>
    </button>
    {#if canReview && open}
      <div class="flex flex-wrap gap-2">
        {#if step.status === "review"}
          <Button size="sm" variant="outline" onclick={() => start("accept")}>Accept</Button>
          <Button size="sm" variant="outline" onclick={() => start("reject")}>Reject</Button>
        {/if}
        <Button size="sm" variant="ghost" onclick={() => start("decline")}>Decline</Button>
      </div>
    {/if}
  </div>
  {#if expanded}
    <div id={`step-${step.step_key}`} class="space-y-3 border-t p-3">
      <p class="text-body-sm [overflow-wrap:anywhere]">{step.goal}</p>
      {#if step.blocked_reason}<p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">Blocked: {step.blocked_reason.text}</p>{/if}
      {#if step.waiting_on.steps.length || step.waiting_on.decisions.length}<p class="text-body-sm text-muted-foreground">Waits on {[...step.waiting_on.steps, ...step.waiting_on.decisions].join(", ")}</p>{/if}
      {#if step.drop_reason}<p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">Reason: {step.drop_reason}</p>{/if}
      {#if step.result?.summary}<p class="text-body-sm [overflow-wrap:anywhere]"><span class="text-muted-foreground">Result:</span> {step.result.summary}</p>{/if}
      {#if shas.length}
        <ul class="flex flex-wrap gap-2" aria-label="Result commits">
          {#each shas as sha (sha)}<li class="flex items-center gap-1 break-all font-mono text-caption">{shortSha(sha)}<CopyButton value={sha} variant="ghost" size="icon" class="h-6 w-6" aria-label={`Copy ${shortSha(sha)}`} /></li>{/each}
        </ul>
      {/if}
      {#if step.acceptance}<p class="text-body-sm [overflow-wrap:anywhere]"><span class="text-muted-foreground">{review}:</span> {step.acceptance.evidence} <Timestamp value={step.acceptance.at} class="text-muted-foreground" /></p>{/if}
      <section aria-label={`Checks of ${step.step_key}`} class="space-y-1"><h4 class="text-body-sm font-medium">Checks</h4><PlanChecks {planId} stepKey={step.step_key} /></section>
      {#if mine.length}
        <section aria-label={`Complaints of ${step.step_key}`} class="space-y-1">
          <h4 class="text-body-sm font-medium">Complaints</h4>
          <ul class="space-y-1 text-body-sm">
            {#each mine as complaint (complaint.id)}<li class="[overflow-wrap:anywhere]"><span class="font-mono">{complaint.complaint_key}</span> {complaint.state === "open" ? "Open" : complaint.state === "resolved" ? "Resolved" : "Rejected"}: {complaint.text}{#if complaint.resolution} · {complaint.resolution}{/if}</li>{/each}
          </ul>
        </section>
      {/if}
      <section aria-label={`Journal of ${step.step_key}`} class="space-y-1"><h4 class="text-body-sm font-medium">Journal</h4><PlanJournal {planId} step={step.step_key} revision={planRevision} /></section>
    </div>
  {/if}
</li>

<ConfirmDialog bind:open={dialogOpen} title={copy.title} description={copy.description} confirmLabel={copy.confirm} destructive={action === "decline"} busy={busy} {error} confirmDisabled={!text.trim()} size="md" onConfirm={submit}>
  <FormField id={`review-${step.step_key}`} label={copy.label} required>
    {#snippet children(control)}<Textarea id={`review-${step.step_key}`} bind:value={text} rows={4} maxlength={4000} aria-describedby={control.describedBy} />{/snippet}
  </FormField>
</ConfirmDialog>
