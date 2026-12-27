<script lang="ts">
  /**
   * The protocol level the host agents speak, as one row of Settings > Rollout: how many hosts are
   * current, the counts behind it. Nothing here can be set, and the server never blocks a host for
   * being behind (a host below the level updates by itself), so nothing here is a warning.
   */
  import { formatDateTime } from "#lib/utils/format.ts";
  import { Fact, Facts, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Table } from "#lib/components/ui/table/index.ts";
  import { communicatorApiQuery, type ApiLevelCounts } from "#lib/api/communicator-api.ts";

  const query = communicatorApiQuery();
  const levels = $derived(query.data ?? null);

  const rows = $derived(
    levels
      ? ([
          ["Hosts", levels.clients.hosts],
          ["Live communicators", levels.clients.communicators],
        ] as Array<[string, ApiLevelCounts]>)
      : [],
  );
  const hosts = $derived(levels?.clients.hosts ?? null);
  const source = $derived(!levels ? "" : levels.override_min_api !== null && levels.override_min_api > levels.default_min_api
    ? `Set by an operator${levels.override_updated_at ? `, ${formatDateTime(levels.override_updated_at)}` : ""}`
    : "Built in");
  const COLUMNS = ["Seen", "Below minimum", "Below current", "At current", "Not reported"];
</script>

{#if query.isError}
  <div class="px-4 py-3"><StateBlock state="error" cause={query.error} message={`Could not load the protocol level: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry protocol level" /></div>
{:else if levels && hosts}
  <SettingsRow id="host-agent-levels" label="Host agent protocol" value={hosts.observed > 0 ? `${hosts.at_current} of ${hosts.observed} hosts current` : `Level ${levels.api_version}`}>
    {#snippet info()}
      <p>The language host agents and this server speak. A host below the minimum updates at once, one behind the current level once no agent runs there.</p>
      <p>A host is never blocked for being behind.</p>
    {/snippet}
    <Facts class="max-w-md">
      <Fact label="Current level" value={levels.api_version} />
      <Fact label="Minimum level">{levels.min_api} <span class="text-muted-foreground">· {source}</span></Fact>
    </Facts>
    <Table regionLabel="Host agent protocol level counts" class="text-body-sm">
      <caption class="sr-only">Clients that stated their level in the last 6 hours, counted since the server started.</caption>
      <thead><tr class="border-b text-left">
        <th scope="col" class="py-1.5 pr-4 font-medium text-muted-foreground">Clients</th>
        {#each COLUMNS as column (column)}<th scope="col" class="py-1.5 pl-4 text-right font-medium text-muted-foreground">{column}</th>{/each}
      </tr></thead>
      <tbody>
        {#each rows as [label, counts] (label)}
          <tr class="border-b last:border-0">
            <th scope="row" class="py-1.5 pr-4 text-left font-normal">{label}</th>
            {#each [counts.observed, counts.below_min, counts.below_current, counts.at_current, counts.unreported] as value, i (i)}<td class="py-1.5 pl-4 text-right tabular-nums">{value}</td>{/each}
          </tr>
        {/each}
      </tbody>
    </Table>
    <p class="text-caption text-muted-foreground">Reported in the last 6 hours and since the server started.</p>
  </SettingsRow>
{/if}
