<script lang="ts">
  /** The work of a run as live steps: what is done, who is on what, what still waits. A task opens what it left behind. */
  import { SvelteSet } from "svelte/reactivity";
  import Check from "@lucide/svelte/icons/check";
  import type { WorkflowRun, WorkflowTask } from "#lib/api/workflows.ts";
  import { LiveSteps, MoreOptions } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import KnowledgeSource from "./KnowledgeSource.svelte";
  import OpenRow from "./OpenRow.svelte";
  import RunTaskDetail from "./RunTaskDetail.svelte";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  import { memberOf } from "./helpers";
  import { RUN_TONE } from "./run-state";
  import { foldedTasks, taskStep, taskWord } from "./run-words";

  type Props = { run: WorkflowRun; tasks: WorkflowTask[] };
  let { run, tasks }: Props = $props();
  const open = new SvelteSet<string>();
  let unfolded = $state(false);
  const hidden = $derived(unfolded ? 0 : foldedTasks(tasks));
  const steps = $derived(tasks.map(taskStep));
  const byId = $derived(new Map(tasks.map((task) => [task.task_id, task])));
  const titleOf = (id: string) => byId.get(id)?.title ?? id;
</script>

{#if hidden}
  <Button variant="ghost" size="sm" class="-ml-1.5 mb-3 gap-3 text-muted-foreground hover:text-foreground" onclick={() => (unfolded = true)}><Check class="h-4 w-4 text-primary" aria-hidden="true" />Show {hidden} finished tasks</Button>
{/if}
<LiveSteps steps={steps.slice(hidden)} label="Tasks of this run">
  {#snippet item(step)}
    {@const task = byId.get(step.id)!}
    {@const word = taskWord(task.status)}
    {@const owner = task.claim ? memberOf(run, task.claim.owner_address_id) : null}
    {@const plan = run.document?.tasks.find((entry) => entry.id === task.task_id)}
    {@const sources = run.document?.knowledge.filter((source) => plan?.knowledge_ids.includes(source.id)) ?? []}
    {@const waits = task.status === "pending" ? (plan?.depends_on ?? task.depends_on ?? []).filter((id) => !["succeeded", "skipped"].includes(byId.get(id)?.status ?? "")) : []}
    {@const settled = ["succeeded", "skipped"].includes(task.status)}
    <OpenRow title={task.title} muted={task.status === "pending" || task.status === "skipped"} bind:open={() => open.has(task.task_id), (next) => { if (next) open.add(task.task_id); else open.delete(task.task_id); }}>
      {#snippet meta()}
        {#if owner}<span class="inline-flex items-center gap-1.5">{#if owner.engine}<EngineMark engine={owner.engine} class="h-3.5 w-3.5" />{/if}<span class="min-w-0 self-baseline">{owner.host ? `${owner.name} on ${owner.host}` : owner.name}</span></span>
        {:else if word && task.reason}{task.reason}{/if}
      {/snippet}
      {#snippet end()}{#if word}<span class={RUN_TONE[word.tone]}>{word.text}</span>{/if}{/snippet}
      <div class="space-y-4">
        {#if owner && task.reason}<p>{task.reason}</p>{/if}
        {#if task.status === "uncertain"}<p>Somebody has to check the old process and what it changed before another attempt can start.</p>{/if}
        <!-- A source that has to be read first is what keeps a task nobody took from starting. -->
        {#if task.attempt_no || settled || sources.some((source) => source.required_check)}<RunTaskDetail runId={run.run_id} taskId={task.task_id} />{/if}
        {#if plan}
          {#snippet instructions()}
            <div class="space-y-4">
              <WorkflowMarkdown text={plan.instructions} />
              {#if plan.acceptance_criteria.length}<div><h3 class="section-label mb-1">Done when</h3><ul class="list-disc space-y-1 pl-5">{#each plan.acceptance_criteria as criterion, i (i)}<li>{criterion}</li>{/each}</ul></div>{/if}
              {#if plan.execution_hint}<div><h3 class="section-label mb-1">Access</h3><p>{plan.execution_hint}</p></div>{/if}
              {#if sources.length}<div class="space-y-3"><h3 class="section-label -mb-2">To read</h3>{#each sources as source (source.id)}<KnowledgeSource {source} />{/each}</div>{/if}
            </div>
          {/snippet}
          {#if settled}<MoreOptions label="Instructions">{@render instructions()}</MoreOptions>{:else}{@render instructions()}{/if}
        {/if}
        {#if waits.length}<p class="text-body-sm text-muted-foreground">Waits for {waits.map((id) => `“${titleOf(id)}”`).join(", ")}</p>{/if}
        {#if task.claim}<p class="text-caption text-muted-foreground">Claim {task.claim.generation}, {task.claim.recovery ? "checking an earlier attempt" : "doing the work"}</p>{/if}
      </div>
    </OpenRow>
  {/snippet}
</LiveSteps>
