<script lang="ts">
  /**
   * The caption under a collapsed engine group's pool meters: what expires unused at each
   * account's next reset at the pool's current pace, from the server's simulation (`waste`).
   * Hidden while nothing would expire or the server has no pace for the engine. Informational,
   * never warning-toned: losing quota at a reset is not a fault.
   */
  import { Timestamp } from "$lib/components/page";
  import { paceQuery } from "$lib/api/accounts";
  import { paceEngines, wasteRows } from "$lib/components/accounts/pace";

  let { engine, nameOf }: { engine: string; nameOf?: (accountId: number) => string | null | undefined } = $props();
  const query = paceQuery();
  const rows = $derived.by(() => {
    const pace = paceEngines($query.data, [engine])[0];
    return pace && pace.demand.per_hour !== null ? wasteRows(pace, nameOf) : [];
  });
</script>

{#if rows.length}
  <p class="mt-1 text-caption text-muted-foreground" data-testid="pool-expiring">
    Expires at the next reset at the current pace:
    {#each rows as row, index (`${row.account_id}-${row.at}`)}{index ? ", " : ""}<span class="font-medium text-foreground">{row.points} points</span> of {row.label} <Timestamp value={row.at} />{/each}
  </p>
{/if}
