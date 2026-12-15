<script lang="ts">
  import { tick } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Server from "@lucide/svelte/icons/server";
  import Plus from "@lucide/svelte/icons/plus";
  import HostUpdateSteps from "./HostUpdateSteps.svelte";
  import { DataTable, StateBlock, HostName } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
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
  import type { HostListItem } from "#lib/api/types.ts";
  import type { HostRow, HostsListState } from "./hostsListState.svelte";
  import { HOST_GROUPS, type HostGroupId } from "./host-groups";
  import type { AttentionItem } from "./hostAttention";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason, type Capability } from "#lib/auth/capabilities.ts";

  type Props = {
    state: HostsListState;
    loading: boolean;
    error: string | Error | null;
    onRetry: () => void;
    onAdd: () => void;
    onReviewAccess: () => void;
  };
  let { state: list, loading, error, onRetry, onAdd, onReviewAccess }: Props = $props();

  const daemons = hostDaemonsQuery();
  const STATUS = HOST_STATUS_PILL;

  const GROUP_LABEL = Object.fromEntries(HOST_GROUPS.map((group) => [group.id, group.label])) as Record<HostGroupId, string>;
  /** Phone cards, in the same groups as the table (one unnamed group when a sort is chosen). */
  const phoneGroups = $derived(
    list.grouped
      ? HOST_GROUPS.map((group) => ({ id: group.id, label: group.label as string | null, rows: list.rows.filter((row) => row.group === group.id) })).filter((group) => group.rows.length > 0)
      : [{ id: "all", label: null, rows: list.rows }],
  );

  // "Show install command" opens the host page's install dialog without leaving the list.
  let installTarget = $state<HostListItem | null>(null);
  let installer = $state<InstallCommand>();
  async function install(host: HostListItem): Promise<void> {
    installTarget = host;
    await tick();
    await installer?.mint();
  }
  // The button needs what its action needs (a minted install command, an opened access window).
  const needs = (item: AttentionItem): Capability => (item.fix === "install" ? "hosts.manage" : "hosts.activate_insecure");
  const allowed = (item: AttentionItem): boolean => $authStore.can(needs(item));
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

<!-- The call to action and its one button, in place (C1: a waiting access request or the install command). -->
{#snippet attention(host: HostListItem, items: AttentionItem[])}
  <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
    <span class="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{items[0].text}</span>
    <Button size="sm" variant="outline" class="pointer-coarse:min-h-11" aria-label={`${items[0].action}: ${host.fqdn}`} title={allowed(items[0]) ? items[0].hint : readOnlyReason(needs(items[0]))} disabled={!allowed(items[0])} onclick={() => act(items[0], host)}>{items[0].action}</Button>
    {#if items.length > 1}
      <!-- The rest is a click/tap/keyboard away, not hover-only. -->
      <Popover.Root>
        <Popover.Trigger>
          {#snippet child({ props })}
            <button
              {...props}
              type="button"
              class="inline-flex min-h-6 shrink-0 items-center rounded px-1 text-caption text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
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
                <Button size="sm" variant="outline" class="pointer-coarse:min-h-11" aria-label={`${item.action}: ${host.fqdn}`} title={allowed(item) ? undefined : readOnlyReason(needs(item))} disabled={!allowed(item)} onclick={() => act(item, host)}>{item.action}</Button>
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
  group={list.grouped ? (row: HostRow) => ({ id: row.group, label: GROUP_LABEL[row.group] }) : undefined}
  columns={5}
>
  {#snippet emptyAction()}
    {#if $authStore.can("hosts.security_transition")}<Button variant="outline" size="sm" onclick={onAdd}><Plus class="h-4 w-4" /> Add host</Button>{/if}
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
          <a href={resolve(`hosts/${host.id}`)} aria-label={host.fqdn} class="block min-w-0 whitespace-normal font-mono font-medium [overflow-wrap:anywhere] hover:underline"><HostName name={host.fqdn} /></a>
          <CopyButton value={host.fqdn} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label={`Copy FQDN ${host.fqdn}`} toastMessage="FQDN copied" />
        </span>
        <span class="block truncate font-mono text-caption text-muted-foreground">{host.ip4 ?? host.ip6 ?? "no address"}</span>
        <HostUpdateSteps compact update={host.cxx_update} host={host.fqdn} />
      </Table.Cell>
      <Table.Cell>
        <span class="inline-flex flex-wrap items-center gap-1.5">
          <StatusPill tone={STATUS[kind].tone} label={STATUS[kind].label} />
          {#if isInsecureWindowActive(host)}<InsecureCountdown plain until={host.insecure_enabled_until} />{/if}
        </span>
      </Table.Cell>
      <Table.Cell class="max-w-[28rem]">
        {#if items.length === 0}
          <span class="sr-only">Nothing needs attention</span>
        {:else}
          {@render attention(host, items)}
        {/if}
      </Table.Cell>
      <Table.Cell>
        <span class="flex flex-wrap items-center gap-2">
          <EngineChips {host} />
        </span>
        <!-- The daemon is not a third engine: its own line, in the muted ink (C-5). -->
        <DaemonIndicator host={daemons.data?.hosts.find((d) => d.host_id === host.id)} />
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
    {#each phoneGroups as group (group.id)}
      <section class="space-y-2" aria-labelledby={group.label ? `hosts-group-${group.id}` : undefined}>
        {#if group.label}<h3 id={`hosts-group-${group.id}`} class="text-body-sm font-semibold" data-group={group.id}>{group.label} <span class="font-normal tabular-nums text-muted-foreground">{group.rows.length}</span></h3>{/if}
        <ul class="space-y-2" aria-label={group.label ?? "Hosts"}>
          {#each group.rows as { host, items } (host.id)}
            {@const kind = hostStatusKind(host, list.now)}
            <li class="rounded-md border bg-card p-3" data-host-id={host.id}>
              <!-- Wraps: with large text the status moves under the name instead of squeezing it to one letter a line. -->
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div class="min-w-0 flex-1 basis-40">
                  <!-- Wraps: a name that needs the whole line gets it and Copy moves under it, so a DNS label is not split (C-10). -->
                  <span class="flex flex-wrap items-start gap-1">
                    <a href={resolve(`hosts/${host.id}`)} aria-label={host.fqdn} class="block min-w-0 whitespace-normal font-mono font-medium [overflow-wrap:anywhere] hover:underline pointer-coarse:-my-2.5 pointer-coarse:py-2.5"><HostName name={host.fqdn} /></a>
                    <CopyButton value={host.fqdn} variant="ghost" size="icon" class="h-7 w-7 shrink-0 pointer-coarse:-my-2 pointer-coarse:size-11" aria-label={`Copy FQDN ${host.fqdn}`} toastMessage="FQDN copied" />
                  </span>
                  <span class="block truncate font-mono text-caption text-muted-foreground">{host.ip4 ?? host.ip6 ?? "no address"}</span>
                  <HostUpdateSteps compact update={host.cxx_update} host={host.fqdn} />
                </div>
                <StatusPill tone={STATUS[kind].tone} label={STATUS[kind].label} />
              </div>
              <!-- Open access closes by itself: muted words on a line of their own, so the hostname keeps its width (C1, C-6). -->
              {#if isInsecureWindowActive(host)}<p class="mt-1" data-testid="host-open-access"><InsecureCountdown plain until={host.insecure_enabled_until} /></p>{/if}
              <!-- Engine chips keep a line of their own (FR-30). -->
              <div class="mt-2 flex flex-wrap items-center gap-2">
                <EngineChips {host} />
              </div>
              <DaemonIndicator host={daemons.data?.hosts.find((d) => d.host_id === host.id)} />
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
      </section>
    {/each}
  </div>
{/if}

