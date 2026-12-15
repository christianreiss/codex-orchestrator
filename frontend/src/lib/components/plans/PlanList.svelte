<script lang="ts">
  /**
   * The plans table. Rows that need the operator come first (the server sorts);
   * "Waiting on you" is a count only above zero (C1), and a lost coordinator is
   * the one other warning word.
   */
  import { resolve } from "$app/paths";
  import { DataTable, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import type { PlanRow } from "#lib/api/plans.ts";
  import { coordinatorWords, stateWord } from "./plan-model.ts";

  type Props = {
    items: PlanRow[] | undefined;
    loading: boolean;
    error: Error | null;
    onRetry: () => void;
    filtered: boolean;
    onClearFilters: () => void;
  };
  let { items, loading, error, onRetry, filtered, onClearFilters }: Props = $props();
</script>

<DataTable {items} {loading} {error} {onRetry} {filtered} {onClearFilters} reflow caption="Plans" emptyTitle="No plans yet" emptyDescription="An agent creates a plan for a long task; it appears here." key={(plan) => plan.id}>
  {#snippet head()}
    <Table.Head>Plan</Table.Head><Table.Head>Project</Table.Head><Table.Head>State</Table.Head><Table.Head>Current step</Table.Head><Table.Head>Steps accepted</Table.Head><Table.Head>Waiting on you</Table.Head><Table.Head>Updated</Table.Head>
  {/snippet}
  {#snippet row(plan)}
    {@const lost = coordinatorWords(plan)}
    <Table.Row>
      <Table.Cell class="max-sm:pb-0">
        <a class="font-medium underline underline-offset-4 [overflow-wrap:anywhere]" href={resolve(`plans/${plan.id}`)}>{plan.title}</a>
        {#if lost}<p class="mt-1 inline-flex items-center gap-1 text-body-sm font-medium text-warning" data-testid="plan-coordinator-lost"><WarningIcon class="h-3.5 w-3.5" aria-hidden="true" />{lost}</p>{/if}
      </Table.Cell>
      <Table.Cell>{plan.project?.slug ?? "—"}</Table.Cell>
      <Table.Cell>{stateWord(plan)}</Table.Cell>
      <Table.Cell class="font-mono text-body-sm">{plan.current_step ?? "—"}</Table.Cell>
      <Table.Cell class="tabular-nums">{plan.steps.accepted}/{plan.steps.total}</Table.Cell>
      <Table.Cell>
        {#if plan.operator_decisions > 0}<span class="inline-flex items-center gap-1 font-medium text-warning" data-testid="plan-waiting"><WarningIcon class="h-3.5 w-3.5" aria-hidden="true" /><span class="tabular-nums">{plan.operator_decisions}</span> {plan.operator_decisions === 1 ? "decision" : "decisions"}</span>{/if}
      </Table.Cell>
      <Table.Cell><Timestamp value={plan.updated_at} /></Table.Cell>
    </Table.Row>
  {/snippet}
</DataTable>
