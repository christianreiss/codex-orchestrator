<script lang="ts">
  /** Every agent that has an address: whether it listens, where it runs and what waits for it. The row opens its address and options. */
  import { agentAddressUnreachableNote, agentMessagingAddressesQuery, type AgentAdminAddress } from "#lib/api/agentMessaging.ts";
  import { allWatchdogsQuery } from "#lib/api/watchdogs.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import AddressSheet from "./AddressSheet.svelte";
  import type { MessagingFilters } from "./messaging-filters.svelte";
  import MessagingList from "./MessagingList.svelte";
  import { presenceState, routeLabel, watchdogLive } from "./messaging-words";
  import Peer from "./Peer.svelte";

  type Props = { filters: MessagingFilters; enabled: boolean; count?: string; failed?: boolean; /** There is nothing here to search. */ bare?: boolean };
  let { filters, enabled, count = $bindable(), failed = $bindable(), bare = $bindable() }: Props = $props();
  const addresses = agentMessagingAddressesQuery();
  const all = $derived(addresses.data?.addresses);
  const needle = $derived(filters.search.trim().toLowerCase());
  const items = $derived(all?.filter((item) => [routeLabel(item), item.alias, item.address, item.engine, item.fqdn, item.username].join(" ").toLowerCase().includes(needle)));
  $effect.pre(() => { count = needle && items && all ? `${items.length} of ${all.length}` : undefined; failed = addresses.isError; bare = !all?.length && !addresses.isPending; });
  const stateOf = (item: AgentAdminAddress) => presenceState(item, agentAddressUnreachableNote(item.ineligible_reason, enabled));
  // One read for every row: whose session comes back by itself after a crash or a capacity stop.
  const watchdogs = allWatchdogsQuery();
  const watched = $derived(new Set([...(watchdogs.data?.watchdogs ?? []), ...(watchdogs.data?.quota_runs ?? [])].filter((item) => watchdogLive(item.status)).map((item) => item.target)));

  let picked = $state<AgentAdminAddress | null>(null);
  let open = $state(false);
  const selected = $derived(picked && (all?.find((item) => item.id === picked!.id) ?? picked));
</script>

{#snippet state(item: AgentAdminAddress)}
  {@const now = stateOf(item)}
  <span class={now.dot === "on" ? "text-foreground" : undefined}>{now.words}</span>{#if now.note}{" · "}{now.note}{/if}{#if watched.has(item.address)}{" · "}Recovery on{/if}
{/snippet}

<MessagingList
  title="Addresses" {items} key={(item) => item.id} heads={["Agent", "State", "Host", "Waiting", "Last seen"]} widths={["w-[36%]", "", "", "pr-10 text-right"]}
  label={routeLabel} dot={(item) => stateOf(item).dot} onOpen={(item) => { picked = item; open = true; }}
  loading={addresses.isPending} error={addresses.error ?? null} onRetry={() => void addresses.refetch()}
  filtered={needle !== ""} onClear={() => filters.clear()} empty={["No agent has an address yet", "An agent gets one when it starts through cxx."]}
>
  {#snippet name(item)}<Peer address={item} />{/snippet}
  {#snippet cells(item)}
    <Table.Cell class="text-body-sm text-muted-foreground">{@render state(item)}</Table.Cell>
    <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><span title={item.fqdn}>{item.fqdn?.split(".")[0] ?? "—"}</span></Table.Cell>
    <Table.Cell class="pr-10 text-right text-body-sm tabular-nums text-muted-foreground">{item.queue_depth === undefined ? "—" : item.queue_depth || ""}</Table.Cell>
    <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={item.last_seen_at} fallback="Never" /></Table.Cell>
  {/snippet}
  {#snippet facts(item)}{@const now = stateOf(item)}<div class="fact-line"><span class={now.dot === "on" ? "text-foreground" : undefined}>{now.words}</span>{#if now.note}<span>{now.note}</span>{/if}{#if watched.has(item.address)}<span>Recovery on</span>{/if}<span>{item.fqdn?.split(".")[0] ?? "Unknown host"}</span>{#if item.queue_depth}<span>{item.queue_depth} waiting</span>{/if}<Timestamp value={item.last_seen_at} fallback="Never seen" /></div>{/snippet}
</MessagingList>

<AddressSheet {open} address={selected} state={selected && stateOf(selected)} onClose={() => (open = false)} />
