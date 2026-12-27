<script lang="ts">
  /**
   * What a plan asks the operator, each decision with its answer in place: the board's own question, the one
   * answer path (D8). A group whose questions come with recommendations is answered in one confirmed step.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { runBoardWrite } from "#lib/api/board.ts";
  import type { PlanDecision } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import PlanChoices from "./PlanChoices.svelte";
  import PlanQuestion from "./PlanQuestion.svelte";
  import { decisionBatches, optionLabel, type DecisionBatch } from "./plan-model.ts";
  import { refusal } from "./plans-actions.ts";

  type Props = { project: string | null; decisions: PlanDecision[]; me: string | null; canAnswer: boolean };
  let { project, decisions, me, canAnswer }: Props = $props();
  const client = useQueryClient();
  const batches = $derived(decisionBatches(decisions));
  const recommended = (items: PlanDecision[]) => items.filter((decision) => decision.recommendation && decision.question_ref);

  let batch = $state.raw<DecisionBatch>({ key: "", boardKey: null, label: "", decisions: [] });
  let open = $state(false);
  let requestId: string | null = null;
  let busy = $state(false);
  let error = $state<string | null>(null);
  const words = $derived(`${batch.decisions.length} ${batch.decisions.length === 1 ? "recommendation" : "recommendations"}`);
  function ask(next: DecisionBatch): void {
    batch = { ...next, decisions: recommended(next.decisions) };
    requestId = null;
    error = null;
    open = true;
  }
  async function accept(): Promise<void> {
    if (!project || busy) return;
    requestId ??= newRequestId();
    busy = true;
    error = null;
    const result = await runBoardWrite("question_answer_group", { slug: project, batch_key: batch.boardKey, question_ids: batch.decisions.map((decision) => decision.question_ref!.question_id) }, requestId);
    busy = false;
    if (!result.ok) { error = refusal({ ok: false, message: result.message, uncertain: !!result.uncertain }); return; }
    open = false;
    await Promise.all([["plan"], ["plans"], ["board-inbox"]].map((queryKey) => client.invalidateQueries({ queryKey })));
  }
</script>

<section class="space-y-8" aria-label="Needs you" data-testid="plan-needs-you">
  {#each batches as group (group.key)}
    <div class="space-y-6" data-testid="plan-batch">
      {#if group.key}
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 class="text-h2">{group.label}</h2>
          {#if canAnswer && project && recommended(group.decisions).length > 1}<Button variant="outline" size="sm" aria-label={`Accept recommendations for ${group.label}`} onclick={() => ask(group)}>Accept recommendations</Button>{/if}
        </div>
      {/if}
      {#each group.decisions as decision (decision.id)}
        <article class="space-y-3" aria-label={`Decision ${decision.decision_key}`} data-decision={decision.decision_key}>
          <div class="flex flex-wrap items-baseline gap-x-3">
            <svelte:element this={group.key ? "h3" : "h2"} class="min-w-0 text-h3 [overflow-wrap:anywhere]">{decision.title}</svelte:element>
            <p class="fact-line text-body-sm text-muted-foreground"><span><span class="font-mono text-caption">{decision.decision_key}</span></span>{#if decision.blocks.length}<span>{decision.blocks.join(", ")} {decision.blocks.length === 1 ? "waits" : "wait"} for it</span>{/if}</p>
          </div>
          {#if decision.question_ref && project}
            <PlanQuestion questionId={decision.question_ref.question_id} {project} {me} answering={canAnswer} />
          {:else}
            <p class="max-w-[65ch] [overflow-wrap:anywhere]">{decision.question}</p>
            <PlanChoices {decision} />
            <p class="text-body-sm text-muted-foreground">Answer it where it was asked: on the board or in the portal.</p>
          {/if}
        </article>
      {/each}
    </div>
  {/each}
</section>

<ConfirmDialog bind:open title={`Accept recommendations for ${batch.label}`} description="Each question is answered with its recommended choice, as your answer." confirmLabel={`Accept ${words}`} {busy} {error} confirmDisabled={!batch.decisions.length} size="md" onConfirm={accept}>
  <ul class="max-h-60 divide-y overflow-y-auto text-body" aria-label="Decisions to accept">
    {#each batch.decisions as decision (decision.id)}
      <li class="py-2 [overflow-wrap:anywhere]">{decision.title} <span class="block font-medium">{optionLabel(decision, decision.recommendation?.choice_id)}</span></li>
    {/each}
  </ul>
</ConfirmDialog>
