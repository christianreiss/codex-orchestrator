<script lang="ts">
  /**
   * A run before any agent works on it, as four steps: answer the questions, confirm the summary, start,
   * report. The step that needs somebody is open; what was answered before can still be changed.
   */
  import { tick, untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { workflowsApi, workflowRunKeys, type WorkflowDefinition, type WorkflowRun } from "#lib/api/workflows.ts";
  import { DraftGuard, LiveSteps, MoreOptions, SaveState, Timestamp, type LiveStep } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import OpenRow from "./OpenRow.svelte";
  import RunSummary from "./RunSummary.svelte";
  import WorkflowRunForm from "./WorkflowRunForm.svelte";
  import { memberOf, preparationErrors } from "./helpers";
  import { preparationSteps } from "./run-words";

  let { run, allowed = false }: { run: WorkflowRun; allowed?: boolean } = $props();
  const client = useQueryClient();
  const preparation = $derived(run.preparation!);
  const summary = $derived(preparation.summary);
  const confirmation = $derived(preparation.confirmation);
  const editable = $derived(run.status === "pending");
  const steps = $derived(preparationSteps(run));
  const definition = $derived({ document: run.document!, workflow_id: run.workflow_id, version: run.workflow_version } as WorkflowDefinition);

  let dirty = $state(false);
  let changing = $state(false);
  let errors = $state<Record<string, string>>({});
  // Agreements are typed here: what the server holds only replaces them while nothing was typed.
  let notes = $state("");
  let notesBaseline = $state("");
  $effect(() => { const saved = preparation.notes ?? ""; if (untrack(() => notes === notesBaseline)) notes = saved; notesBaseline = saved; });
  const notesDirty = $derived(notes !== notesBaseline);

  let focusRevision = $state<number | null>(null);
  $effect(() => {
    if (!summary || focusRevision !== summary.revision) return;
    focusRevision = null;
    requestAnimationFrame(() => document.getElementById("execution-summary-heading")?.focus());
  });
  let request: { fingerprint: string; id: string } | null = null;
  const review = createMutation(() => ({
    mutationFn: (action: "present_summary" | "confirm_summary") => {
      const body = { action, expected_run_version: run.version, ...(action === "present_summary" ? { notes } : { summary_revision: summary!.revision }) };
      const fingerprint = JSON.stringify(body);
      if (request?.fingerprint !== fingerprint) request = { fingerprint, id: crypto.randomUUID() };
      return workflowsApi.control(run.run_id, { ...body, client_request_id: request.id });
    },
    onSuccess: async (result, action) => {
      request = null;
      errors = {};
      notesBaseline = notes;
      await client.invalidateQueries({ queryKey: workflowRunKeys.all });
      if (action === "present_summary") focusRevision = result.preparation?.summary?.revision ?? null;
    },
  }));
  async function presentSummary() {
    errors = preparationErrors(run.document!, run.inputs, preparation.questions);
    if (Object.keys(errors).length) { await tick(); document.getElementById("workflow-preparation-errors")?.focus(); return; }
    review.mutate("present_summary");
  }
</script>

{#snippet failure()}
  {#if review.error}
    <div class="space-y-2"><SaveState error={review.error} /><Button variant="outline" size="sm" onclick={() => client.invalidateQueries({ queryKey: workflowRunKeys.all })}>Reload this run</Button></div>
  {/if}
{/snippet}
{#snippet answers()}<WorkflowRunForm {run} {definition} allowed={allowed && !review.isPending} {errors} bind:dirty />{/snippet}
{#snippet agreements()}
  {#if allowed}
    <MoreOptions label="Additional agreements" summary={notes.trim() ? "noted" : ""} open={!!preparation.notes}>
      <FormField id="preparation-notes" label="What else was agreed"><Textarea id="preparation-notes" rows={2} class="min-h-16 text-body" disabled={review.isPending} bind:value={notes} oninput={(event) => event.stopPropagation()} /></FormField>
    </MoreOptions>
  {/if}
{/snippet}
{#snippet reviewing()}{#if allowed}<Button variant={dirty ? "ghost" : "default"} disabled={dirty || review.isPending} onclick={presentSummary}>{review.isPending ? "Working…" : "Review the summary"}</Button>{/if}{/snippet}
{#snippet body(step: LiveStep)}
  {#if step.id === "questions"}
    <div class="space-y-5">
      {#if Object.keys(errors).length}
        <div id="workflow-preparation-errors" tabindex="-1" role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body text-destructive-muted-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
          <p class="font-medium">Complete these answers first</p>
          <ul class="mt-1 space-y-0.5 text-body-sm">{#each Object.entries(errors) as [id, error] (id)}<li><a class="underline underline-offset-2" href={`#${id}`} onclick={(event) => { event.preventDefault(); document.getElementById(id)?.focus(); }}>{error}</a></li>{/each}</ul>
        </div>
      {/if}
      <WorkflowRunForm {run} {definition} allowed={allowed && !review.isPending} {errors} bind:dirty more={agreements} next={reviewing} />
      {@render failure()}
    </div>
  {:else if step.id === "summary"}
    <div class="space-y-5">
      <RunSummary {run} />
      {#if allowed}
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button disabled={dirty || review.isPending} onclick={() => review.mutate("confirm_summary")}>{review.isPending ? "Confirming…" : "Confirm summary"}</Button>
          <p class="text-body-sm text-muted-foreground" role="status">{dirty ? "Save your answers first." : run.coordinator ? `${memberOf(run, run.coordinator.address_id).name} may start right after.` : "It then waits for an agent."}</p>
        </div>
        {@render failure()}
      {/if}
    </div>
  {/if}
{/snippet}

<DraftGuard dirty={notesDirty} />
<LiveSteps {steps} label="Workflow progress">
  {#snippet item(step)}
    {#if step.id === "questions" && editable && step.state === "done"}
      <OpenRow title={step.label} bind:open={changing} keep={dirty}>{#snippet meta()}{dirty && !changing ? "changes not saved yet" : "change answers"}{/snippet}{@render answers()}</OpenRow>
    {:else if step.id === "summary" && step.state === "done" && summary}
      <OpenRow title={step.label}>
        {#snippet meta()}<Timestamp value={confirmation!.time} />, {confirmation!.channel === "web" ? "here" : "in a conversation"}{/snippet}
        <RunSummary {run} />
        {#if confirmation!.user_confirmation}<p class="mt-4 whitespace-pre-wrap break-words text-body-sm text-muted-foreground">{confirmation!.user_confirmation}</p>{/if}
      </OpenRow>
    {:else}
      <div class="pt-2">
        <h2 class={["text-body", step.state === "active" ? "font-semibold" : "text-muted-foreground"]}>{step.label}</h2>
        {#if step.id === "work" && confirmation && editable && run.coordinator}
          <p class="text-body-sm text-muted-foreground" role="status">{confirmation.start_notification?.status === "queued" ? "The start message is queued for the coordinator. No work has started yet." : `${memberOf(run, run.coordinator.address_id).name} can start it now.`}</p>
        {/if}
        {#if step.state === "active" && editable}<div class="pb-2 pt-3">{@render body(step)}</div>{/if}
      </div>
    {/if}
  {/snippet}
</LiveSteps>
