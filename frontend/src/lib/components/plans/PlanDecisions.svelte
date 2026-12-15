<script lang="ts">
  /**
   * Decisions in fact order. Asked ones are the Needs-you rows: each embeds the
   * board question (`PlanQuestion`), a batch offers "Accept recommendations for
   * <group>", and a decision without a reachable question is shown read-only.
   * Then what an agent decided for you (neutral, with Change decision), then
   * answered, then withdrawn. Agent-decided and open decisions are never counted.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { plansApi, type PlanDecision } from "#lib/api/plans.ts";
  import { runBoardWrite } from "#lib/api/board.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import PlanQuestion from "./PlanQuestion.svelte";
  import { planWrite } from "./plans-actions.ts";
  import { decisionBatches, decisionSections, optionLabel, outcomeWords } from "./plan-model.ts";

  type Props = {
    planId: string;
    project: string | null;
    decisions: PlanDecision[];
    me: string | null;
    canReview: boolean;
    canAnswer: boolean;
    /** Render only the asked decisions (the Needs-you region), or only the rest. */
    part: "asked" | "rest";
  };
  let { planId, project, decisions, me, canReview, canAnswer, part }: Props = $props();

  const qc = useQueryClient();
  const sections = $derived(decisionSections(decisions));
  const askedBatches = $derived(decisionBatches(sections.asked));
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ["plan"] }), qc.invalidateQueries({ queryKey: ["plans"] }), qc.invalidateQueries({ queryKey: ["board-inbox"] })]);

  // Accept recommendations for one batch: one confirmation listing the decisions, one board command.
  let acceptBatch = $state<{ key: string; label: string; items: PlanDecision[] } | null>(null);
  let acceptOpen = $state(false);
  let acceptId = $state<string | null>(null);
  let acceptBusy = $state(false);
  let acceptError = $state<string | null>(null);
  const recommended = (items: PlanDecision[]) => items.filter((decision) => decision.recommendation && decision.question_ref);
  function openAccept(key: string, label: string, items: PlanDecision[]) {
    acceptBatch = { key, label, items: recommended(items) };
    acceptId = null;
    acceptError = null;
    acceptOpen = true;
  }
  async function accept() {
    if (!acceptBatch || !project) return;
    acceptId ??= newRequestId();
    acceptBusy = true;
    acceptError = null;
    const result = await runBoardWrite("question_answer_group", { slug: project, batch_key: acceptBatch.key, question_ids: acceptBatch.items.map((decision) => decision.question_ref!.question_id) }, acceptId);
    acceptBusy = false;
    if (result.ok) { acceptOpen = false; acceptId = null; await refresh(); } else acceptError = result.uncertain ? `${result.message} Try again: the same request is sent.` : result.message;
  }

  // Change an agent's decision.
  let change = $state<PlanDecision | null>(null);
  let changeOpen = $state(false);
  let choice = $state("");
  let text = $state("");
  let changeId = $state<string | null>(null);
  let changeBusy = $state(false);
  let changeError = $state<string | null>(null);
  function openChange(decision: PlanDecision) {
    change = decision;
    choice = decision.outcome?.choice_id ?? "";
    text = "";
    changeId = null;
    changeError = null;
    changeOpen = true;
  }
  async function submitChange() {
    if (!change || !text.trim()) return;
    changeId ??= newRequestId();
    changeBusy = true;
    changeError = null;
    const target = change;
    const result = await planWrite(() => plansApi.override(planId, target.decision_key, { request_id: changeId!, expected_revision: target.revision, ...(choice ? { choice_id: choice } : {}), text: text.trim() }));
    changeBusy = false;
    if (result.ok) { changeOpen = false; changeId = null; await refresh(); } else { changeError = result.uncertain ? `${result.message} Try again: the same request is sent.` : result.message; if (result.code === "plan_revision_conflict") await refresh(); }
  }
</script>

{#snippet header(decision: PlanDecision, tone: "ask" | "plain")}
  <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
    <span class="font-mono text-body-sm text-muted-foreground">{decision.decision_key}</span>
    <h3 class="text-body font-medium [overflow-wrap:anywhere]">{decision.title}</h3>
    {#if tone === "plain"}<Badge variant="outline">{decision.state === "decided" ? "Decided by agent" : decision.state === "open" ? "Not asked yet" : decision.state === "answered" ? "Answered" : "Withdrawn"}</Badge>{/if}
  </div>
  {#if decision.blocks.length}<p class="text-body-sm text-muted-foreground">Blocks {decision.blocks.join(", ")}</p>{/if}
{/snippet}

{#snippet readOnly(decision: PlanDecision)}
  <div class="space-y-1">
    <p class="text-body-sm [overflow-wrap:anywhere]">{decision.question}</p>
    {#if decision.options.length}
      <ul class="text-body-sm text-muted-foreground">
        {#each decision.options as option (option.id)}<li>{option.label}{#if decision.recommendation?.choice_id === option.id} · Recommended{/if}</li>{/each}
      </ul>
    {/if}
  </div>
{/snippet}

{#if part === "asked"}
  {#each askedBatches as batch (batch.key)}
    <div class="space-y-3" data-testid="plan-batch">
      {#if batch.key}
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-body font-medium">{batch.label}</h3>
          {#if canAnswer && project && recommended(batch.decisions).length}
            <Button variant="outline" size="sm" onclick={() => openAccept(batch.key, batch.label, batch.decisions)}>Accept recommendations for {batch.label}</Button>
          {/if}
        </div>
      {/if}
      {#each batch.decisions as decision (decision.id)}
        <article class="space-y-2 rounded-md border p-3" aria-label={`Decision ${decision.decision_key}`} data-decision={decision.decision_key}>
          {@render header(decision, "ask")}
          {#if decision.question_ref && project}
            <PlanQuestion questionId={decision.question_ref.question_id} {project} {me} answering={canAnswer} />
          {:else}
            {@render readOnly(decision)}
            <p class="text-body-sm text-muted-foreground">Answer it where it was asked: on the board or in the portal.</p>
          {/if}
        </article>
      {/each}
    </div>
  {/each}
{:else}
  {#each [{ id: "decided", title: "Decided for you", items: sections.decided }, { id: "open", title: "Not asked yet", items: sections.open }, { id: "answered", title: "Answered", items: sections.answered }, { id: "withdrawn", title: "Withdrawn", items: sections.withdrawn }] as group (group.id)}
    {#if group.items.length}
      <div class="space-y-2" data-testid={`plan-decisions-${group.id}`}>
        <h3 class="text-body font-medium text-muted-foreground">{group.title}</h3>
        {#each group.items as decision (decision.id)}
          <article class="space-y-1.5 rounded-md border p-3" aria-label={`Decision ${decision.decision_key}`}>
            {@render header(decision, "plain")}
            {@render readOnly(decision)}
            {#if decision.outcome}
              <p class="text-body-sm"><span class="text-muted-foreground">Outcome:</span> <span class="[overflow-wrap:anywhere]">{outcomeWords(decision)}</span> <Timestamp value={decision.outcome.at} class="text-muted-foreground" /></p>
              {#if decision.outcome.reason}<p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">Reason: {decision.outcome.reason}</p>{/if}
            {/if}
            {#if decision.supersedes?.text}<p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">Replaced: {decision.supersedes.choice_id ? `${optionLabel(decision, decision.supersedes.choice_id)}: ` : ""}{decision.supersedes.text}</p>{/if}
            {#if canReview && (decision.state === "decided" || decision.state === "answered")}
              <Button variant="outline" size="sm" onclick={() => openChange(decision)}>Change decision</Button>
            {/if}
          </article>
        {/each}
      </div>
    {/if}
  {/each}
{/if}

<ConfirmDialog
  bind:open={acceptOpen}
  title={`Accept recommendations for ${acceptBatch?.label ?? "this group"}`}
  description="Each question below is answered with its recommended choice, as your answer, and its blocked steps are released."
  confirmLabel={`Accept ${acceptBatch?.items.length ?? 0} recommendations`}
  busy={acceptBusy}
  error={acceptError}
  confirmDisabled={!acceptBatch?.items.length}
  size="md"
  onConfirm={accept}
>
  <ul class="max-h-60 space-y-1 overflow-y-auto text-body-sm" aria-label="Decisions to accept">
    {#each acceptBatch?.items ?? [] as decision (decision.id)}
      <li class="[overflow-wrap:anywhere]"><span class="font-mono">{decision.decision_key}</span> {decision.title}: <span class="font-medium">{optionLabel(decision, decision.recommendation?.choice_id)}</span></li>
    {/each}
  </ul>
</ConfirmDialog>

<ConfirmDialog
  bind:open={changeOpen}
  title={`Change decision ${change?.decision_key ?? ""}`}
  description="Your answer replaces the earlier one. Steps already accepted that this decision blocked are reopened through a complaint."
  confirmLabel={`Change ${change?.decision_key ?? "decision"}`}
  busy={changeBusy}
  error={changeError}
  confirmDisabled={!text.trim()}
  size="md"
  onConfirm={submitChange}
>
  {#if change?.options.length}
    <FormField id="change-choice" label="Choice">
      {#snippet children(control)}<SimpleSelect id="change-choice" bind:value={choice} options={[{ value: "", label: "No choice, text only" }, ...change!.options.map((option) => ({ value: option.id, label: option.label }))]} aria-describedby={control.describedBy} class="w-full" />{/snippet}
    </FormField>
  {/if}
  <FormField id="change-text" label="Why" required>
    {#snippet children(control)}<Textarea id="change-text" bind:value={text} rows={3} maxlength={4000} aria-describedby={control.describedBy} />{/snippet}
  </FormField>
</ConfirmDialog>
