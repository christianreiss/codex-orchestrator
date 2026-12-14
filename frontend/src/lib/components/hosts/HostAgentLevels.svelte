<script lang="ts">
  /**
   * The protocol level the host agents speak, as one quiet line under the host
   * list with the counts behind a disclosure. Diagnostics only: nothing here
   * can be set, and the server never blocks a host for being behind (a host
   * below the level updates by itself), so nothing here is a warning.
   */
  import { formatDateTime } from "#lib/utils/format.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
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
</script>

{#if query.isError}
  <StateBlock state="error" cause={query.error} message={`Host agent protocol level could not be loaded: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry protocol level" />
{:else if levels && hosts}
  <details class="text-body-sm text-muted-foreground" id="host-agent-levels">
    <summary class="cursor-pointer">
      Host agent protocol: level {levels.api_version}, minimum {levels.min_api}
      {#if hosts.observed > 0}· {hosts.at_current} of {hosts.observed} hosts at the current level{:else}· no host has reported its level since this server started{/if}
    </summary>
    <div class="mt-3 space-y-3">
      <p>
        The protocol level between host agents and this server. A host agent below the minimum updates immediately; one between
        the minimum and the current level updates once no agents are online. The server never blocks a host for being behind.
      </p>
      <dl class="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-3">
        <div><dt class="text-caption">Current level</dt><dd class="font-mono text-foreground">{levels.api_version}</dd></div>
        <div><dt class="text-caption">Minimum level</dt><dd class="font-mono text-foreground">{levels.min_api}</dd></div>
        <div>
          <dt class="text-caption">Minimum source</dt>
          <dd class="text-foreground">
            {#if levels.override_min_api !== null && levels.override_min_api > levels.default_min_api}
              Operator override ({levels.override_min_api}){levels.override_updated_at ? `, set ${formatDateTime(levels.override_updated_at)}` : ""}
            {:else}
              Built-in default ({levels.default_min_api})
            {/if}
          </dd>
        </div>
      </dl>
      <Table regionLabel="Host agent protocol level counts" class="caption-top text-body-sm">
        <caption class="pb-1 text-left text-caption">
          Clients that stated their level in the last 6 hours, counted by this API process since it started; a restart refills them within one poll.
        </caption>
        <thead>
          <tr class="border-b text-left text-caption">
            <th scope="col" class="py-1 pr-4 font-medium">Clients</th>
            <th scope="col" class="py-1 pr-4 text-right font-medium">Seen</th>
            <th scope="col" class="py-1 pr-4 text-right font-medium">Below minimum</th>
            <th scope="col" class="py-1 pr-4 text-right font-medium">Below current</th>
            <th scope="col" class="py-1 pr-4 text-right font-medium">At current</th>
            <th scope="col" class="py-1 text-right font-medium">Level not reported</th>
          </tr>
        </thead>
        <tbody>
          {#each rows as [label, counts] (label)}
            <tr class="border-b last:border-0">
              <th scope="row" class="py-1 pr-4 text-left font-normal">{label}</th>
              <td class="py-1 pr-4 text-right tabular-nums">{counts.observed}</td>
              <td class="py-1 pr-4 text-right tabular-nums">{counts.below_min}</td>
              <td class="py-1 pr-4 text-right tabular-nums">{counts.below_current}</td>
              <td class="py-1 pr-4 text-right tabular-nums">{counts.at_current}</td>
              <td class="py-1 text-right tabular-nums">{counts.unreported}</td>
            </tr>
          {/each}
        </tbody>
      </Table>
      <p class="text-caption">
        Below current includes below minimum. Hosts running builds that predate the API level report nothing and are listed separately.
      </p>
    </div>
  </details>
{/if}
