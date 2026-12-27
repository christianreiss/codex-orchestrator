<script lang="ts">
  /** Which hosts to show: the four quick views as segments, everything rarer behind one Filter button (on a phone, all of it). */
  import { MediaQuery } from "svelte/reactivity";
  import { FilterMenu, FilterOptions, SegmentedControl } from "#lib/components/page/index.ts";
  import { FLAG_OPTIONS, STATUS_OPTIONS, type HostsListState, type SortField } from "./hostsListState.svelte";

  /** `loaded` is false while the list has no data (loading, or a failed load): a count is then unknown, never 0. */
  let { state: list, loaded = true }: { state: HostsListState; loaded?: boolean } = $props();
  const phone = new MediaQuery("max-width: 639px");
  const ORDERS: ReadonlyArray<{ value: SortField; label: string }> = [
    { value: "group", label: "By state" },
    { value: "fqdn", label: "Name" },
    { value: "last_refresh", label: "Last contact" },
  ];
  const amount = (id: string): number => (id === "all" ? list.counts.total : id === "online" ? list.counts.online : id === "offline" ? list.counts.offline : list.counts.attention);
  const views = $derived(STATUS_OPTIONS.map((option) => ({ value: option.id, label: option.label, amount: loaded ? amount(option.id) : null })));
  const active = $derived(list.flags.length + (phone.current && list.status !== "all" ? 1 : 0));
</script>

{#if !phone.current}<SegmentedControl label="Show hosts" options={views} value={list.status} onChange={(value) => list.setStatus(value)} />{/if}
<FilterMenu {active} onClear={() => list.clear()}>
  {#if phone.current}<FilterOptions label="Show hosts" options={views.map((view) => ({ ...view, amount: view.amount ?? undefined }))} value={list.status} onChange={(value) => list.setStatus(value)} />{/if}
  <FilterOptions label="Only hosts that are" options={FLAG_OPTIONS.map((option) => ({ value: option.id, label: option.label }))} value={list.flags} onChange={(value) => list.toggleFlag(value)} />
  <FilterOptions label="Order" options={ORDERS} value={list.sortField} onChange={(value) => list.setSort(value)} />
</FilterMenu>
