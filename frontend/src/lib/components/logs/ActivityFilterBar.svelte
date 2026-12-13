<script lang="ts">
  /** Search, host, extra type-specific filters, time window and count for the Activity feed. */
  import type { Snippet } from "svelte";
  import { Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import type { HostFqdnSummary } from "#lib/api/types.ts";
  import type { ActivityFilters } from "./activity-filters.svelte";
  import { TIME_WINDOWS, parseWindow } from "./event-model";

  type Props = {
    feed: ActivityFilters;
    hosts: HostFqdnSummary[];
    count: string;
    searchLabel: string;
    /** Offer "System (no host)" — only admin changes can have no host. */
    includeSystem?: boolean;
    /** Filters that only apply to one data source (action, status). */
    extra?: Snippet;
  };
  let { feed, hosts, count, searchLabel, includeSystem = false, extra }: Props = $props();

  const hostName = (host: HostFqdnSummary) => host.fqdn || host.hostname || `Host #${host.id}`;
</script>

<Toolbar bind:search={feed.q} searchPlaceholder={searchLabel} {count}>
  {#snippet filters()}
    <SimpleSelect class="w-48" aria-label="Filter by host" bind:value={feed.host} options={[{ value: "all", label: "All hosts" }, ...(includeSystem ? [{ value: "system", label: "System (no host)" }] : []), ...hosts.map((host) => ({ value: String(host.id), label: hostName(host) }))]} />
    {@render extra?.()}
    <SimpleSelect class="w-44" aria-label="Time window" value={feed.window} onValueChange={(value) => (feed.window = parseWindow(value))} options={TIME_WINDOWS} />
  {/snippet}
  {#snippet actions()}
    {#if feed.active}<Button variant="ghost" size="sm" onclick={() => feed.reset()}>Clear filters</Button>{/if}
  {/snippet}
</Toolbar>
