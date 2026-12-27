<script lang="ts">
  /** What a run was asked to do, as the operator confirms it: goal, answers, agreements and the planned tasks. */
  import type { WorkflowRun } from "#lib/api/workflows.ts";
  import { Fact, Facts, MoreOptions } from "#lib/components/page/index.ts";
  import TaskSequence from "./TaskSequence.svelte";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  import { answerWords } from "./helpers";
  let { run }: { run: WorkflowRun } = $props();
  const summary = $derived(run.preparation!.summary!);
</script>

<div class="space-y-4" role="group" aria-label="Execution summary">
  <div>
    <h3 id="execution-summary-heading" tabindex="-1" class="section-label mb-1 outline-hidden">Goal</h3>
    <WorkflowMarkdown text={summary.goal} />
  </div>
  <Facts label="Answers" class="[--fact-label:14rem]">
    {#each run.document?.inputs ?? [] as input (input.key)}<Fact label={input.label}><span class="whitespace-pre-wrap">{answerWords(summary.inputs[input.key])}</span></Fact>{/each}
    {#each summary.questions as question (question.id)}<Fact label={question.question}><span class="whitespace-pre-wrap">{answerWords(question.answer)}</span></Fact>{/each}
  </Facts>
  {#if summary.notes}<div><h3 class="section-label mb-1">Also agreed</h3><WorkflowMarkdown text={summary.notes} /></div>{/if}
  <MoreOptions label="Planned tasks" summary={String(summary.tasks.length)}>
    <TaskSequence document={{ tasks: summary.tasks.map((task) => ({ depends_on: [], knowledge_ids: [], ...run.document?.tasks.find((entry) => entry.id === task.id), ...task })), knowledge: run.document?.knowledge }} label="Planned tasks" />
  </MoreOptions>
</div>
