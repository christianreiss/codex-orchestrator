<script lang="ts">
  /**
   * The steps of a plan as live steps, the current one open: what is done, who is on what, what still waits.
   * What is open belongs to the reader: a live update moves the marks and never closes a step.
   */
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import Check from "@lucide/svelte/icons/check";
  import type { PlanDetail } from "#lib/api/plans.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { LiveSteps, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import OpenRow from "#lib/components/workflows/OpenRow.svelte";
  import { foldedHead } from "#lib/components/workflows/run-words.ts";
  import PlanStepDetail from "./PlanStepDetail.svelte";
  import type { PlanAgent } from "./plan-model.ts";
  import { liveStep, orderedSteps, stepWord, TERMINAL_STEPS } from "./plan-model.ts";

  type Props = { plan: PlanDetail; agentOf: (addressId: string) => PlanAgent; canReview: boolean };
  let { plan, agentOf, canReview }: Props = $props();
  const ordered = $derived(orderedSteps(plan.steps));
  const byKey = $derived(new Map(ordered.map((step) => [step.step_key, step])));
  const closed = $derived(plan.plan.state === "completed");
  const current = untrack(() => (closed ? null : plan.list.current_step));
  const open = new SvelteSet<string>(current ? [current] : []);
  let unfolded = $state(false);
  const hidden = $derived(unfolded ? 0 : foldedHead(ordered, (step) => TERMINAL_STEPS.has(step.status)));
</script>

{#if !ordered.length}
  <p class="text-body text-muted-foreground">No steps yet.</p>
{:else}
  {#if hidden}<Button variant="ghost" size="sm" class="-ml-1.5 mb-3 gap-3 text-muted-foreground hover:text-foreground" onclick={() => (unfolded = true)}><Check class="h-4 w-4 text-primary" aria-hidden="true" />Show {hidden} finished steps</Button>{/if}
  <LiveSteps steps={ordered.slice(hidden).map((step) => liveStep(step, closed))} label="Plan progress">
    {#snippet item(live)}
      {@const step = byKey.get(live.id)!}
      {@const word = stepWord(step, closed)}
      {@const goesOn = !closed && !TERMINAL_STEPS.has(step.status)}
      {@const agent = step.assignee ? agentOf(step.assignee.address_id) : null}
      {@const who = agent && (agent.host ? `${agent.name} on ${agent.host}` : agent.name)}
      <div data-step={step.step_key} data-status={step.status}>
        <OpenRow title={step.title} muted={live.state === "pending" || live.state === "skipped"} bind:open={() => open.has(step.step_key), (next) => { if (next) open.add(step.step_key); else open.delete(step.step_key); }}>
          {#snippet meta()}<span data-part class="font-mono text-caption">{step.step_key}</span>{#if agent && goesOn}<span data-part class="inline-flex items-center gap-1.5">{#if agent.engine}<EngineMark engine={agent.engine} class="h-3.5 w-3.5" />{/if}<span class="min-w-0 self-baseline">{who}</span></span>{/if}{/snippet}
          {#snippet end()}{#if word}<span data-testid="step-status">{word}</span>{:else if step.status === "accepted"}<Timestamp value={step.acceptance?.at ?? step.updated_at} compact />{/if}{/snippet}
          <PlanStepDetail planId={plan.plan.id} {step} live={goesOn} agent={goesOn ? null : who} complaints={plan.complaints.filter((complaint) => complaint.step_key === step.step_key)} journalSeq={plan.plan.journal_seq} {canReview} />
        </OpenRow>
      </div>
    {/snippet}
  </LiveSteps>
{/if}
