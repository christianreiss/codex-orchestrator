<script lang="ts">
  /** The order as it was given, with the rules that came with it. */
  import type { PlanDetail } from "#lib/api/plans.ts";
  let { base }: { base: PlanDetail["base"] } = $props();
  const say = (rule: string) => rule.replace(/_/g, " ");
  const rules = $derived([...(base.rules.push ? [`Push: ${say(base.rules.push)}`] : []), ...(base.rules.deploy ? [`Deploy: ${say(base.rules.deploy)}`] : []), ...(base.rules.approvals ?? []), ...(base.rules.prohibitions ?? [])]);
</script>

{#if base.order_redacted}<p class="text-body text-muted-foreground">The verbatim order is hidden from this account.</p>
{:else if base.order}<p class="max-w-[65ch] whitespace-pre-wrap text-body [overflow-wrap:anywhere]">{base.order}</p>{/if}
{#if rules.length}
  <div>
    <h3 class="section-label mb-1">Rules</h3>
    <ul class="list-disc space-y-0.5 pl-5 text-body" aria-label="Rules">{#each rules as rule (rule)}<li class="[overflow-wrap:anywhere]">{rule}</li>{/each}</ul>
  </div>
{/if}
