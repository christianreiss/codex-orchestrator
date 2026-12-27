<script lang="ts">
  /** How many messages went from which engine to which, ever: rows send, columns receive. */
  import type { AgentActor, AgentDeliveryDirection, AgentMessagingState } from "#lib/api/agentMessaging.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  let { traffic }: { traffic: AgentMessagingState } = $props();
  const fleet = useFleetEngines();
  const lanes = $derived([...traffic.directions, ...(traffic.server_directions ?? [])]);
  // The lanes of a switched-off engine are kept on the server and not listed here.
  const actors = $derived<AgentActor[]>([...$fleet.enabled, "server"].filter((actor): actor is AgentActor => lanes.some((lane) => lane.source_engine === actor || lane.target_engine === actor)));
  const lane = (from: AgentActor, to: AgentActor) => lanes.find((item) => item.source_engine === from && item.target_engine === to);
  const label = (actor: AgentActor) => (isEngine(actor) ? engineLabel(actor) : "Server");
  const lost = (item: AgentDeliveryDirection) => item.dead + item.ambiguous;
  const outcome = (item: AgentDeliveryDirection) => (item.source_engine === "server" ? "accepted" : item.target_engine === "server" ? "answered" : "done");
  const words = (item: AgentDeliveryDirection) => [`${item.total} in total`, `${item.completed} ${outcome(item)}`, item.pending ? `${item.pending} not finished` : "", item.dead ? `${item.dead} not delivered` : "", item.ambiguous ? `${item.ambiguous} with unknown outcome` : ""].filter(Boolean).join(", ");
</script>

<section aria-labelledby="traffic-by-engine">
  <h3 id="traffic-by-engine" class="section-label mb-1">Traffic by engine</h3>
  {#if !lanes.some((item) => item.total > 0)}
    <p class="text-body-sm text-muted-foreground">No messages recorded yet.</p>
  {:else}
    <table class="w-full table-fixed text-right text-body-sm tabular-nums">
      <caption class="sr-only">Messages from the engine in the row to the engine in the column</caption>
      <thead><tr class="border-b text-muted-foreground">
        <th scope="col" class="w-24 py-2 text-left font-normal">From → to</th>
        {#each actors as to (to)}<th scope="col" class="py-2 font-normal" title={label(to)}>{#if isEngine(to)}<EngineMark engine={to} labelled class="align-middle" />{:else}Server{/if}</th>{/each}
      </tr></thead>
      <tbody class="divide-y">
        {#each actors as from (from)}
          <tr>
            <th scope="row" class="truncate py-2 text-left align-top font-medium">{label(from)}</th>
            {#each actors as to (to)}
              {@const item = lane(from, to)}
              <td class="py-2 align-top" title={item && words(item)}>
                {#if item}<span class="sr-only">{label(from)} → {label(to)}</span> {item.total.toLocaleString("en")}{#if lost(item)}<span class="block text-caption text-muted-foreground">{lost(item)} lost</span>{/if}{:else}<span class="text-muted-foreground">—</span>{/if}
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</section>
