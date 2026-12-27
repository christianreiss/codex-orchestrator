<script lang="ts">
  import { tick } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Plus from "@lucide/svelte/icons/plus";
  import HostUpdateSteps from "./HostUpdateSteps.svelte";
  import { DataTable, StatusDot, HostName } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import { hostDaemonsQuery } from "#lib/api/hostDaemons.ts";
  import { HOST_STATUS_PILL, hostLastSeen, hostLastSeenFallback, hostStatusKind, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import DaemonIndicator from "./DaemonIndicator.svelte";
  import EngineChips from "./EngineChips.svelte";
  import InsecureCountdown from "./InsecureCountdown.svelte";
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
  /** The mark before a name; the words in the Status column say the same. */
  const dot = (host: HostListItem, items: AttentionItem[]) => {
    const kind = hostStatusKind(host, list.now);
    return items.some((item) => item.fix === "review-access") ? "attention" : kind === "not-installed" ? "waiting" : kind === "online" ? "on" : "off";
  };

  const GROUP_LABEL = Object.fromEntries(HOST_GROUPS.map((group) => [group.id, group.label])) as Record<HostGroupId, string>;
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

<!-- How the host is. Under a group's own heading "Online" and "Offline" are said already, so there they are only read out. -->
{#snippet facts(host: HostListItem, items: AttentionItem[])}
  {@const kind = hostStatusKind(host, list.now)}
  <span class={kind === "not-installed" ? "font-medium text-warning" : list.grouped ? "sr-only" : undefined} data-tone={HOST_STATUS_PILL[kind].tone}>{HOST_STATUS_PILL[kind].label}</span>
  {#if isInsecureWindowActive(host)}<span data-testid="host-open-access"><InsecureCountdown plain until={host.insecure_enabled_until} /></span>{/if}
  {#each items.filter((item) => item.fix === "review-access") as item (item.id)}<span class="font-medium text-warning">{item.text}</span>{/each}
{/snippet}

<!-- What the operator has to do about it, with its one button (C1). -->
{#snippet actions(host: HostListItem, items: AttentionItem[])}
  {#each items as item (item.id)}
    <Button size="sm" variant="outline" class="-my-1 pointer-coarse:min-h-11" aria-label={`${item.action}: ${host.fqdn}`} title={allowed(item) ? item.hint : readOnlyReason(needs(item))} disabled={!allowed(item)} onclick={() => act(item, host)}>{item.action}</Button>
  {/each}
{/snippet}

{#if installTarget}
  {#key installTarget.id}
    <InstallCommand bind:this={installer} id={String(installTarget.id)} fqdn={installTarget.fqdn} curlInsecure={installTarget.curl_insecure} host={installTarget} />
  {/key}
{/if}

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
  caption="Hosts"
  group={list.grouped ? (row: HostRow) => ({ id: row.group, label: GROUP_LABEL[row.group] }) : undefined}
  columns={5}
>
  {#snippet emptyAction()}
    {#if $authStore.can("hosts.security_transition")}<Button onclick={onAdd}><Plus class="h-4 w-4" /> Add host</Button>{/if}
  {/snippet}
  {#snippet head()}
    <SortableHead label="Name" active={list.sortField === "fqdn"} dir={list.sortDir} onclick={() => list.setSort("fqdn")} />
    <Table.Head>Engines</Table.Head>
    <SortableHead label="Last contact" active={list.sortField === "last_refresh"} dir={list.sortDir} onclick={() => list.setSort("last_refresh")} />
    <Table.Head><span class={list.grouped ? "sr-only" : undefined}>Status</span></Table.Head>
    <Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>
  {/snippet}
  {#snippet row({ host, items }: HostRow)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => open(event, host.id)} data-host-id={host.id}>
      <Table.Cell class="min-w-48 max-w-[22rem] lg:min-w-56">
        <span class="flex items-baseline gap-2.5">
          <StatusDot state={dot(host, items)} class="translate-y-[-1px]" />
          <a href={resolve(`hosts/${host.id}`)} aria-label={host.fqdn} class="block min-w-0 whitespace-normal rounded-sm font-mono text-body-sm font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring"><HostName name={host.fqdn} /></a>
        </span>
        <HostUpdateSteps compact update={host.cxx_update} host={host.fqdn} />
      </Table.Cell>
      <Table.Cell>
        <!-- The daemon is not a third engine: words behind the logos, in the muted ink (C-5). -->
        <span class="flex flex-wrap items-center gap-x-3 gap-y-1"><EngineChips {host} /><DaemonIndicator host={daemons.data?.hosts.find((d) => d.host_id === host.id)} /></span>
      </Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={hostLastSeen(host)} fallback={hostLastSeenFallback(host)} /></Table.Cell>
      <Table.Cell class="max-w-[30rem] text-body-sm text-muted-foreground"><span class="flex flex-wrap items-center gap-x-3 gap-y-1"><span class="fact-line">{@render facts(host, items)}</span>{@render actions(host, items)}</span></Table.Cell>
      <Table.Cell class="py-0"><span class="row-actions justify-end"><CopyButton value={host.fqdn} variant="ghost" size="icon-sm" aria-label={`Copy FQDN ${host.fqdn}`} toastMessage="FQDN copied" /></span></Table.Cell>
    </Table.Row>
  {/snippet}
  <!-- On a phone: its name, then how it is; the whole row opens it. -->
  {#snippet phone({ host, items }: HostRow)}
    <div data-host-id={host.id}>
      <span class="flex flex-wrap items-baseline gap-x-2.5">
        <span class="flex min-w-0 flex-1 basis-32 items-baseline gap-2.5">
          <StatusDot state={dot(host, items)} class="translate-y-[-1px]" />
          <a href={resolve(`hosts/${host.id}`)} aria-label={host.fqdn} class="block min-w-0 flex-1 rounded-sm font-mono text-body-sm font-medium outline-hidden [overflow-wrap:anywhere] min-h-6 after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"><HostName name={host.fqdn} /></a>
        </span>
        <span class="ml-auto shrink-0"><EngineChips {host} /></span>
      </span>
      <div class="relative z-10 mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-[1.125rem] text-body-sm text-muted-foreground pointer-events-none [&_button]:pointer-events-auto">
        <span class="fact-line">
          {@render facts(host, items)}
          {#if hostLastSeen(host)}<Timestamp value={hostLastSeen(host)} />{/if}
          <DaemonIndicator host={daemons.data?.hosts.find((d) => d.host_id === host.id)} />
        </span>
        {@render actions(host, items)}
      </div>
      <div class="pl-[1.125rem]"><HostUpdateSteps compact update={host.cxx_update} host={host.fqdn} /></div>
    </div>
  {/snippet}
</DataTable>
