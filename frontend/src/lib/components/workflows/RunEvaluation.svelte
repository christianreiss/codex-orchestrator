<script lang="ts">
  /** What the coordinator learned from a run: a verdict, why, and what became of the workflow. */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { workflowKeys, workflowsApi, type WorkflowRun } from "#lib/api/workflows.ts";
  import { MoreOptions, StateBlock } from "#lib/components/page/index.ts";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  import WorkflowValue from "./WorkflowValue.svelte";
  import WorkflowVersionDiff from "./WorkflowVersionDiff.svelte";
  import { LONE_LINK, canceledBeforeExecution } from "./helpers";
  let { run }: { run: WorkflowRun } = $props();

  const applied = createQuery(() => ({ queryKey: workflowKeys.definition(run.workflow_id, run.evaluation?.applied_version), queryFn: () => workflowsApi.get(run.workflow_id, run.evaluation!.applied_version), enabled: !!run.evaluation?.applied_version }));
  const draft = $derived((run.evaluation?.draft ?? null) as Record<string, unknown> | null);
  const final = $derived(run.evaluation?.status === "final");
  const verdict = $derived(draft?.decision === "no_change" ? (final ? "No changes needed" : "Proposed: no change") : draft?.decision === "revise" ? (final ? "Workflow improved" : "Proposed: improve the workflow") : "Draft");
  const diff = $derived(run.evaluation?.diff ?? applied.data?.diff);
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const findings = $derived(list(draft?.findings).map((finding) => (typeof finding === "object" && finding && "text" in finding ? finding.text : finding)));
  const lessons = $derived(list(draft?.lessons));
</script>

{#snippet points(label: string, items: unknown[])}
  {#if items.length}<MoreOptions {label} summary={String(items.length)}><ul class="list-disc space-y-1.5 pl-5">{#each items as item, i (i)}<li><WorkflowValue value={item} /></li>{/each}</ul></MoreOptions>{/if}
{/snippet}

{#if canceledBeforeExecution(run)}<p class="text-body text-muted-foreground" data-testid="evaluation-not-needed">Not needed: nothing ran.</p>
{:else if draft}
  <div class="space-y-3">
    <div class="flex flex-wrap items-baseline gap-x-3"><h3 class="text-h3">{verdict}</h3>{#if run.evaluation?.applied_version}<a class="{LONE_LINK} text-body" href={resolve(`workflows/definitions/${encodeURIComponent(run.workflow_slug ?? run.workflow_id)}?version=${run.evaluation.applied_version}`)}>Published version {run.evaluation.applied_version}</a>{/if}</div>
    {#if typeof draft.reason === "string"}<WorkflowMarkdown text={draft.reason} />{/if}
    <div>
      {@render points("Findings", findings)}
      {@render points("Lessons for the next runs", lessons)}
      {#if diff}<MoreOptions label="Workflow changes"><WorkflowVersionDiff {diff} /></MoreOptions>{/if}
    </div>
    {#if applied.isError}<StateBlock state="error" cause={applied.error} message="Could not load what changed in the workflow." onRetry={() => applied.refetch()} />{/if}
  </div>
{:else}<p class="text-body text-muted-foreground">Waiting for the coordinator's evaluation.</p>{/if}
