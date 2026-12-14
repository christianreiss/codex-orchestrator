<script lang="ts">
  import { tick } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Server from "@lucide/svelte/icons/server";
  import Plus from "@lucide/svelte/icons/plus";
  import { DataTable, StateBlock } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import { hostDaemonsQuery } from "#lib/api/hostDaemons.ts";
  import { HOST_STATUS_PILL, hostLastSeen, hostStatusKind, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import { accessDenied, errorText } from "#lib/api/access-denied.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import DaemonIndicator from "./DaemonIndicator.svelte";
  import EngineChips from "./EngineChips.svelte";
  import InsecureCountdown from "./InsecureCountdown.svelte";
  import StatusPill from "./StatusPill.svelte";
  import InstallCommand from "./detail/InstallCommand.svelte";
  import type { AttentionItem } from "./hostAttention";
  import type { HostListItem } from "#lib/api/types.ts";
  import type { HostRow, HostsListState } from "./hostsListState.svelte";

  type Props = {
    state: HostsListState;
    loading: boolean;
    error: string | Error | null;
    onRetry: () => void;
    onAdd: () => void;
    onReviewAccess: () => void;
  };
  let { state: list, loading, error, onRetry, onAdd, onReviewAccess }: Props = $props();

  const SORTS = [
    { field: "fqdn", label: "Name" },
    { field: "attention", label: "Needs attention" },
    { field: "last_refresh", label: "Last contact" },
  ] as const;
  const daemons = hostDaemonsQuery();
  const STATUS = HOST_STATUS_PILL;

  // "Install command" opens the host page's install dialog without leaving the list.
  let installTarget = $state<HostListItem | null>(null);
  let installer = $state<InstallCommand>();
  async function install(host: HostListItem): Promise<void> {
    installTarget = host;
    await tick();
    await installer?.mint();
  }
  function act(item: AttentionItem, host: HostListItem): void {
    if (item.fix === "install") void install(host);
    else onReviewAccess();
  }

  function open(event: MouseEvent, id: number): void {
    // Real links and buttons inside the row keep their own behaviour.
    if ((event.target as HTMLElement).closest("a,button")) return;
    void goto(resolve(`hosts/${id}`));
  }
</script>

{#snippet attention(host: HostListItem, items: AttentionItem[])}
  <span class="flex items-center gap-x-2 max-sm:flex-wrap max-sm:gap-y-1">
    <span class="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{items[0].text}</span>
    <Button size="sm" variant="outline" class="shrink-0" aria-label={`${items[0].action}: ${host.fqdn}`} title={items[0].hint} onclick={() => act(items[0], host)}>{items[0].action}</Button>
    {#if items.length > 1}
      <!-- The rest is a click/tap/keyboard away, not hover-only. -->
      <Popover.Root>
        <Popover.Trigger>
          {#snippet child({ props })}
            <button
              {...props}
              type="button"
              class="inline-flex min-h-6 shrink-0 items-center rounded px-1 text-caption text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Show all ${items.length} items needing attention for ${host.fqdn}`}
            >+{items.length - 1} more</button>
          {/snippet}
        </Popover.Trigger>
        <Popover.Content class="w-72" align="start">
          <p class="mb-1 text-body-sm font-medium">{items.length} items need attention</p>
          <ul class="space-y-2 text-body-sm">
            {#each items as item (item.id)}
              <li class="flex flex-wrap items-center justify-between gap-2">
                <span class="min-w-0 break-words">{item.text}</span>
                <Button size="sm" variant="outline" aria-label={`${item.action}: ${host.fqdn}`} onclick={() => act(item, host)}>{item.action}</Button>
              </li>
            {/each}
          </ul>
        </Popover.Content>
      </Popover.Root>
    {/if}
  </span>
{/snippet}

{#if installTarget}
  {#key installTarget.id}
    <InstallCommand bind:this={installer} hideTrigger id={String(installTarget.id)} fqdn={installTarget.fqdn} curlInsecure={installTarget.curl_insecure} host={installTarget} />
  {/key}
{/if}

<div class={list.rows.length > 0 && !accessDenied(error) ? "max-sm:hidden" : undefined}>
<DataTable
  items={list.rows}
  {loading}
  {error}
  {onRetry}
  key={(row: HostRow) => row.host.id}
  filtered={list.filtered && list.all.length > 0}
  onClearFilters={() => list.clear()}
  emptyTitle="No hosts yet"
  emptyDescription="Add a host to start routing work through it."
  emptyIcon={Server}
  caption="Hosts"
>
  {#snippet emptyAction()}
    <Button variant="outline" size="sm" onclick={onAdd}><Plus class="h-4 w-4" /> Add host</Button>
  {/snippet}
  {#snippet head()}
    <SortableHead label="Name" active={list.sortField === "fqdn"} dir={list.sortDir} onclick={() => list.setSort("fqdn")} />
    <Table.Head>Status</Table.Head>
    <SortableHead label="Needs attention" active={list.sortField === "attention"} dir={list.sortDir} onclick={() => list.setSort("attention")} />
    <Table.Head>Engines</Table.Head>
    <SortableHead label="Last contact" active={list.sortField === "last_refresh"} dir={list.sortDir} onclick={() => list.setSort("last_refresh")} />
  {/snippet}
  {#snippet row({ host, items }: HostRow)}
    {@const kind = hostStatusKind(host, list.now)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => open(event, host.id)} data-host-id={host.id}>
      <Table.Cell class="w-1/4 max-w-[18rem] lg:min-w-48">
        <span class="flex items-start gap-1">
          <a href={resolve(`hosts/${host.id}`)} aria-label={host.fqdn} class="block min-w-0 whitespace-normal font-mono font-medium [overflow-wrap:anywhere] hover:underline">{#each host.fqdn.split(".") as label, i}{#if i > 0}.<wbr />{/if}{label}{/each}</a>
          <CopyButton value={host.fqdn} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label={`Copy FQDN ${host.fqdn}`} toastMessage="FQDN copied" />
        </span>
        <span class="block truncate font-mono text-caption text-muted-foreground">{host.ip4 ?? host.ip6 ?? "no address"}</span>
      </Table.Cell>
      <Table.Cell>
        <span class="inline-flex flex-wrap items-center gap-1.5">
          <StatusPill tone={STATUS[kind].tone} label={STATUS[kind].label} />
          {#if isInsecureWindowActive(host)}<span title="Temporary access is open"><InsecureCountdown until={host.insecure_enabled_until} /></span>{/if}
        </span>
      </Table.Cell>
      <Table.Cell class="max-w-[28rem]">
        {#if items.length === 0}
          <span class="sr-only">No problems</span>
        {:else}
          {@render attention(host, items)}
        {/if}
      </Table.Cell>
      <Table.Cell>
        <span class="flex flex-wrap items-center gap-2">
          <EngineChips {host} />
          <DaemonIndicator host={daemons.data?.hosts.find((d) => d.host_id === host.id)} />
        </span>
      </Table.Cell>
      <Table.Cell class="whitespace-nowrap text-muted-foreground">
        <Timestamp value={hostLastSeen(host)} fallback="Never" />
      </Table.Cell>
    </Table.Row>
  {/snippet}
</DataTable>
</div>
{#if list.rows.length > 0 && !accessDenied(error)}
  <!-- Under 640 px the table would scroll sideways and hide columns; show one card per host instead. -->
  <div class="space-y-2 sm:hidden">
    {#if error}<StateBlock state="error" message={`Refresh failed. Showing previously loaded data. ${errorText(error)}`} {onRetry} />{/if}
    <div class="flex items-center gap-1.5 text-body-sm" role="group" aria-label="Sort hosts">
      <span class="text-muted-foreground">Sort</span>
      {#each SORTS as option (option.field)}
        {@const active = list.sortField === option.field}
        <button
          type="button"
          class={cn("inline-flex min-h-8 items-center gap-1 rounded-md border px-2.5 py-1", active ? "border-primary/40 bg-primary/10 font-medium text-foreground" : "border-input text-muted-foreground")}
          aria-pressed={active}
          onclick={() => list.setSort(option.field)}
        >
          {option.label}{#if active}<span aria-hidden="true">{list.sortDir === "asc" ? "↑" : "↓"}</span>{/if}
        </button>
      {/each}
    </div>
    <ul class="space-y-2" aria-label="Hosts">
      {#each list.rows as { host, items } (host.id)}
        {@const kind = hostStatusKind(host, list.now)}
        <li class="rounded-md border bg-card p-3">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <span class="flex items-start gap-1">
                <a href={resolve(`hosts/${host.id}`)} class="block min-w-0 whitespace-normal font-mono font-medium [overflow-wrap:anywhere] hover:underline">{host.fqdn}</a>
                <CopyButton value={host.fqdn} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label={`Copy FQDN ${host.fqdn}`} toastMessage="FQDN copied" />
              </span>
              <span class="block truncate font-mono text-caption text-muted-foreground">{host.ip4 ?? host.ip6 ?? "no address"}</span>
            </div>
            <span class="inline-flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              <StatusPill tone={STATUS[kind].tone} label={STATUS[kind].label} />
              {#if isInsecureWindowActive(host)}<span title="Temporary access is open"><InsecureCountdown until={host.insecure_enabled_until} /></span>{/if}
            </span>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <EngineChips {host} />
            <DaemonIndicator host={daemons.data?.hosts.find((d) => d.host_id === host.id)} />
          </div>
          <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-body-sm">
            {#if items.length > 0}
              <dt class="text-muted-foreground">Needs attention</dt>
              <dd class="min-w-0">{@render attention(host, items)}</dd>
            {/if}
            <dt class="text-muted-foreground">Last contact</dt>
            <dd class="text-muted-foreground"><Timestamp value={hostLastSeen(host)} fallback="Never" /></dd>
          </dl>
        </li>
      {/each}
    </ul>
  </div>
{/if}

