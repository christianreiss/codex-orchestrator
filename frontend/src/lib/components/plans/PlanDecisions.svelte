<script lang="ts">
  /**
   * Decisions that wait for nobody: what an agent decided for the operator, who may change it, then what is
   * not asked yet, answered or withdrawn, folded. Plain rows without a count (C1).
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { plansApi, type PlanDecision } from "#lib/api/plans.ts";
  import { newRequestId } from "#lib/components/board/board-model.ts";
  import { MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import OpenRow from "#lib/components/workflows/OpenRow.svelte";
  import PlanChoices from "./PlanChoices.svelte";
  import { optionLabel, outcomeSource, outcomeWords, type DecisionSections } from "./plan-model.ts";
  import { planWrite, refusal } from "./plans-actions.ts";

  type Props = { planId: string; sections: DecisionSections; closed: boolean; canReview: boolean };
  let { planId, sections, closed, canReview }: Props = $props();
  const client = useQueryClient();
  const folded = $derived([{ id: "open", title: closed ? "Never answered" : "Not asked yet" }, { id: "answered", title: "Answered" }, { id: "withdrawn", title: "Withdrawn" }] as const);

  let change = $state.raw<PlanDecision | null>(null);
  let open = $state(false);
  let choice = $state("");
  let text = $state("");
  let requestId: string | null = null;
  let busy = $state(false);
  let error = $state<string | null>(null);
  function ask(decision: PlanDecision): void {
    change = decision;
    choice = decision.outcome?.choice_id ?? "";
    text = "";
    requestId = null;
    error = null;
    open = true;
  }
  async function submit(): Promise<void> {
    if (!change || !text.trim() || busy) return;
    const target = change;
    requestId ??= newRequestId();
    const body = { request_id: requestId, expected_revision: target.revision, ...(choice ? { choice_id: choice } : {}), text: text.trim() };
    busy = true;
    error = null;
    const result = await planWrite(() => plansApi.override(planId, target.decision_key, body));
    const stale = !result.ok && result.code === "plan_revision_conflict";
    busy = stale;
    if (result.ok) open = false;
    else error = refusal(result);
    if (result.ok || stale) await Promise.all([["plan"], ["plans"], ["board-inbox"]].map((queryKey) => client.invalidateQueries({ queryKey })));
    if (!stale) return;
    // The page shows the decision as it is now: the next try is a new request about that.
    change = Object.values(sections).flat().find((decision) => decision.id === target.id) ?? target;
    requestId = null;
    busy = false;
  }
</script>

{#snippet rows(items: PlanDecision[], title: string)}
  <ul aria-label={title}>
    {#each items as decision (decision.id)}
      <li data-decision={decision.decision_key}>
        <OpenRow title={decision.title}>
          {#snippet meta()}{#if decision.outcome}{outcomeWords(decision)}{/if}{/snippet}
          {#snippet end()}{#if decision.outcome}<Timestamp value={decision.outcome.at} compact />{/if}{/snippet}
          <div class="space-y-3">
            <p class="max-w-[65ch] [overflow-wrap:anywhere]">{decision.question}</p>
            <PlanChoices {decision} />
            {#if decision.outcome?.reason}<p class="[overflow-wrap:anywhere]"><span class="text-muted-foreground">Why:</span> {decision.outcome.reason}</p>{/if}
            {#if decision.supersedes?.text}<p class="text-muted-foreground [overflow-wrap:anywhere]">Before: {[optionLabel(decision, decision.supersedes.choice_id), decision.supersedes.text].filter(Boolean).join(": ")}</p>{/if}
            <p class="fact-line text-body-sm text-muted-foreground"><span><span class="font-mono text-caption">{decision.decision_key}</span></span>{#if decision.outcome}<span>{outcomeSource(decision.outcome)}</span>{/if}{#if decision.blocks.length}<span>for {decision.blocks.join(", ")}</span>{/if}</p>
            {#if canReview && !closed && (decision.state === "decided" || decision.state === "answered")}<Button variant="outline" size="sm" onclick={() => ask(decision)}>Change decision</Button>{/if}
          </div>
        </OpenRow>
      </li>
    {/each}
  </ul>
{/snippet}

{#if sections.decided.length}
  <div data-testid="plan-decisions-decided">
    <h3 class="section-label mb-1">Decided for you</h3>
    {@render rows(sections.decided, "Decided for you")}
  </div>
{/if}
{#each folded as group (group.id)}
  {#if sections[group.id].length}<MoreOptions label={group.title} testId={`plan-decisions-${group.id}`}>{@render rows(sections[group.id], group.title)}</MoreOptions>{/if}
{/each}

<ConfirmDialog
  bind:open
  title={`Change “${change?.title ?? "decision"}”`}
  description="Your answer replaces the earlier one. Accepted steps that followed it are reopened."
  confirmLabel="Change decision"
  {busy}
  {error}
  confirmDisabled={!text.trim()}
  size="md"
  onConfirm={submit}
>
  <div class="space-y-4">
    {#if change?.options.length}
      <FormField id="change-choice" label="Choice">
        {#snippet children(control)}<SimpleSelect id="change-choice" bind:value={choice} options={[{ value: "", label: "None of them" }, ...change!.options.map((option) => ({ value: option.id, label: option.label }))]} aria-describedby={control.describedBy} class="w-full" />{/snippet}
      </FormField>
    {/if}
    <FormField id="change-text" label="Why" required>
      {#snippet children(control)}<Textarea id="change-text" bind:value={text} rows={3} maxlength={4000} aria-describedby={control.describedBy} />{/snippet}
    </FormField>
  </div>
</ConfirmDialog>
