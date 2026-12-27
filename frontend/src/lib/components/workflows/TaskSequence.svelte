<script lang="ts">
  /** The work of a workflow as a numbered sequence: what comes after what; each task opens its instructions. */
  import type { WorkflowDocument } from "#lib/api/workflows.ts";
  import KnowledgeSource from "./KnowledgeSource.svelte";
  import OpenRow from "./OpenRow.svelte";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  import { afterWords } from "./helpers";
  let { document, label = "Tasks" }: { document: Pick<WorkflowDocument, "tasks"> & Partial<Pick<WorkflowDocument, "knowledge">>; label?: string } = $props();
  const source = (id: string) => document.knowledge?.find((entry) => entry.id === id);
</script>

<ol aria-label={label}>
  {#each document.tasks as task, i (task.id)}
    <li class="relative flex items-start gap-3 pb-1.5 last:pb-0">
      {#if i < document.tasks.length - 1}<span class="absolute bottom-0 left-3 top-9 w-0.5 -translate-x-1/2 rounded-full bg-border" aria-hidden="true"></span>{/if}
      <span class="mt-1.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-secondary text-caption font-semibold tabular-nums text-secondary-foreground" aria-hidden="true">{i + 1}</span>
      <OpenRow title={task.title} class="flex-1 pl-1">
        {#snippet meta()}{afterWords(document.tasks, i)}{/snippet}
        <div class="space-y-4">
          <WorkflowMarkdown text={task.instructions} />
          {#if task.acceptance_criteria?.length}
            <div><h3 class="section-label mb-1">Done when</h3><ul class="list-disc space-y-1 pl-5">{#each task.acceptance_criteria as criterion, n (n)}<li>{criterion}</li>{/each}</ul></div>
          {/if}
          {#if task.execution_hint}<div><h3 class="section-label mb-1">Access</h3><p>{task.execution_hint}</p></div>{/if}
          {#if task.knowledge_ids?.length}
            <div class="space-y-3"><h3 class="section-label -mb-2">To read</h3>{#each task.knowledge_ids as id (id)}{@const entry = source(id)}{#if entry}<KnowledgeSource source={entry} />{:else}<p>{id}</p>{/if}{/each}</div>
          {/if}
        </div>
      </OpenRow>
    </li>
  {/each}
</ol>
