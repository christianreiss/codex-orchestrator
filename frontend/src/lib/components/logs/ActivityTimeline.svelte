<script lang="ts">
  /**
   * What changed in the fleet, newest first, by day. The server searches and pages, so a filter covers the
   * whole log. The list is live: entries glide in at the top while nobody is reading further down, and
   * otherwise wait behind one button, so the reader is never moved.
   */
  import { tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { createQuery, keepPreviousData } from "@tanstack/svelte-query";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import { EventFeed, FilterMenu, FilterOptions, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { accountsApi, accountsKeys } from "#lib/api/accounts.ts";
  import { buildHostLabelMap, changesQuery, hostsForLogsQuery, type ChangesPage } from "#lib/api/logs.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import type { ActivityFilters } from "./activity-filters.svelte.ts";
  import ActivityEntry from "./ActivityEntry.svelte";
  import { groupLabel, type Names } from "./activity-text.ts";
  import { PAGE_SIZE, TIME_WINDOWS, arrivals, byDay, pageCountFor } from "./event-model.ts";

  let { feed }: { feed: ActivityFilters } = $props();

  // Typing waits a moment before it asks again.
  // svelte-ignore state_referenced_locally
  let searched = $state(feed.q);
  $effect(() => {
    const next = feed.q;
    const timer = setTimeout(() => (searched = next), 250);
    return () => clearTimeout(timer);
  });
  const query = createQuery<ChangesPage, Error>(() => ({
    ...changesQuery({ q: searched, host: feed.host, window: feed.window, prefix: feed.action, page: feed.page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  }));
  const hostsQuery = createQuery(() => hostsForLogsQuery());
  const accountsQuery = createQuery(() => ({ queryKey: accountsKeys.all(), queryFn: accountsApi.list, enabled: $authStore.can("auth.read_metadata") }));
  const hosts = $derived(hostsQuery.data ?? []);
  const hostNames = $derived(buildHostLabelMap(hosts));
  const accountNames = $derived(new Map((accountsQuery.data?.accounts ?? []).map((account) => [String(account.id), account.label])));
  const names: Names = { host: (id) => hostNames.get(id), account: (id) => accountNames.get(id) };

  /** The page on screen. A refresh replaces it at once unless somebody is reading: scrolled down, on a later page, or with an entry open. */
  let shown = $state.raw<{ key: string; data: ChangesPage } | null>(null);
  let open = $state<string | null>(null);
  const arrived = new SvelteSet<string>();
  const key = $derived([searched, feed.scope, feed.page].join("\n"));
  const scroller = () => document.getElementById("main-content");
  const reading = () => open !== null || feed.page > 1 || (scroller()?.scrollTop ?? 0) > 48;
  function show(data: ChangesPage) {
    const before = shown?.key === key ? new Set(shown.data.rows.map((row) => String(row.id))) : null;
    arrived.clear();
    if (before) for (const row of data.rows) if (!before.has(String(row.id))) arrived.add(String(row.id));
    shown = { key, data };
  }
  $effect(() => {
    const data = query.data;
    if (!data || query.isPlaceholderData) return;
    void key;
    untrack(() => {
      if (shown?.key !== key) { open = null; show(data); }
      else if (!reading() || arrivals(shown.data, data, feed.page) === 0) show(data);
    });
  });
  const waiting = $derived(shown && query.data && !query.isPlaceholderData && shown.key === key ? arrivals(shown.data, query.data, feed.page) : 0);
  async function showNew() {
    open = null;
    if (feed.page > 1) feed.page = 1;
    else if (query.data) show(query.data);
    await tick();
    scroller()?.scrollTo({ top: 0, behavior: motionMs(1) ? "smooth" : "instant" });
    document.querySelector<HTMLElement>("[data-entry] button[aria-expanded]")?.focus({ preventScroll: true });
  }

  const days = $derived(byDay(shown?.data.rows ?? []));
  const total = $derived(shown?.data.total ?? 0);
  const pageCount = $derived(pageCountFor(total));
  /** Nothing to search or filter: the whole log is empty, or it could not be loaded. A search being cleared keeps its field. */
  const bare = $derived(!feed.active && searched === feed.q && (shown?.key === key ? !total : query.isError && !shown));
  const amount = $derived(`${total.toLocaleString()} ${total === 1 ? "change" : "changes"}`);
  const since = $derived(shown?.data.oldestAt ? new Date(shown.data.oldestAt).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }) : null);
  // A prefix carried in from an old link stays selectable even if nothing matches it any more.
  const groups = $derived.by(() => {
    const found = query.data?.actionGroups ?? [];
    return feed.action && !found.some((group) => group.value === feed.action) ? [{ value: feed.action, count: 0 }, ...found] : found;
  });
  const hostOptions = $derived([{ value: "all", label: "All hosts" }, { value: "system", label: "Without a host" }, ...hosts.map((host) => ({ value: String(host.id), label: hostNames.get(String(host.id)) ?? `Host #${host.id}` }))]);
</script>

<EventFeed page={Math.min(feed.page, pageCount)} {pageCount} onPage={(next) => { feed.page = next; scroller()?.scrollTo({ top: 0 }); }}>
  {#snippet filters()}
    {#if !bare}
      <Toolbar bind:search={feed.q} searchPlaceholder="Search changes" count={feed.active && shown ? amount : undefined}>
        {#snippet filters()}
          <FilterMenu active={feed.set} onClear={() => feed.clearSet()}>
            <div>
              <p class="section-label mb-1.5">What</p>
              <SimpleSelect class="w-full" aria-label="What" bind:value={feed.action} options={[{ value: "", label: "Everything" }, ...groups.map((group) => ({ value: group.value, label: `${groupLabel(group.value)} (${group.count})` }))]} />
            </div>
            <div>
              <p class="section-label mb-1.5">Host</p>
              <SimpleSelect class="w-full" aria-label="Host" bind:value={feed.host} options={hostOptions} />
            </div>
            <FilterOptions label="When" options={TIME_WINDOWS} value={feed.window} onChange={(value) => (feed.window = value)} />
          </FilterMenu>
        {/snippet}
      </Toolbar>
    {/if}
  {/snippet}

  {#if query.isError}
    <StateBlock state={shown ? "stale" : "error"} message={`Could not ${shown ? "refresh" : "load"} the changes`} cause={query.error} onRetry={() => void query.refetch()} busy={query.isFetching} />
  {/if}
  {#if !shown}
    {#if query.isPending}<StateBlock state="loading" message="Loading changes" rows={8} />{/if}
  {:else if !shown.data.rows.length}
    {#if feed.active}<StateBlock state="no-match" onClearFilters={() => feed.reset()} />
    {:else}<StateBlock state="empty" message="No changes yet" description="What people and the system change appears here." />{/if}
  {:else}
    <div class="-mx-3 transition-opacity" class:opacity-60={query.isPlaceholderData} aria-busy={query.isPlaceholderData}>
      <div class="pointer-events-none sticky top-[calc(var(--page-top)+2.75rem)] z-20 flex h-0 justify-center" role="status">
        {#if waiting}<Button size="sm" class="pointer-events-auto animate-arrive rounded-full shadow-pop" onclick={() => void showNew()}><ArrowUp class="h-4 w-4" aria-hidden="true" /> {waiting} new {waiting === 1 ? "change" : "changes"}</Button>{/if}
      </div>
      {#each days as day (day.id)}
        <section aria-labelledby="day-{day.id}">
          <h2 id="day-{day.id}" class="sticky top-[var(--page-top)] z-10 flex h-8 items-center bg-muted px-3 text-body-sm font-semibold">{day.label}</h2>
          <ul class="divide-y divide-border">
            {#each day.rows as row (row.id)}
              <ActivityEntry {row} {names} open={open === String(row.id)} arrived={arrived.has(String(row.id))} onToggle={() => (open = open === String(row.id) ? null : String(row.id))} />
            {/each}
          </ul>
        </section>
      {/each}
    </div>
    <p class="text-body-sm text-muted-foreground">{amount}{#if since}{" "}since {since}{/if}</p>
  {/if}
</EventFeed>
