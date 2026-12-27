<script lang="ts">
  /** Advisor: is it there, who asked it what, and what it answered. */
  import { MediaQuery } from "svelte/reactivity";
  import { toast } from "svelte-sonner";
  import Info from "@lucide/svelte/icons/info";
  import AdvisorAbout from "#lib/components/advisor/AdvisorAbout.svelte";
  import AdvisorSessionSheet from "#lib/components/advisor/AdvisorSessionSheet.svelte";
  import AdvisorTable from "#lib/components/advisor/AdvisorTable.svelte";
  import { advisorVerdict, kindWords } from "#lib/components/advisor/advisor-words.ts";
  import { FilterMenu, FilterOptions, IconAction, Notice, PageShell, SegmentedControl, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { advisorCloseMutation, advisorHealthQuery, advisorSessionsQuery, type AdvisorFilter, type AdvisorSessionRow } from "#lib/api/advisor.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const filterState = new UrlFilters({ q: "", status: "" });
  const phone = new MediaQuery("max-width: 639px");
  const status = $derived((["active", "failed", "closed"].includes(filterState.values.status) ? filterState.values.status : "") as AdvisorFilter["status"]);
  const views = [{ value: "", label: "All" }, { value: "active", label: "Active" }, { value: "failed", label: "Failed" }, { value: "closed", label: "Closed" }];
  const health = advisorHealthQuery();
  const list = advisorSessionsQuery(() => ({ status }));

  const all = $derived(list.data?.sessions);
  const needle = $derived(filterState.values.q.trim().toLowerCase());
  const rows = $derived(all?.filter((row) => [row.caller.name, row.caller.host, row.caller.engine, row.caller.address_id, row.engine, row.model, row.kind, kindWords(row.kind)].join(" ").toLowerCase().includes(needle)));
  // The server sends the newest 200: said only when there are more.
  const count = $derived(needle && rows && all ? `${rows.length} of ${all.length}` : list.data?.truncated ? "Newest 200" : undefined);

  let detailOpen = $state(false);
  let picked = $state<AdvisorSessionRow | null>(null);
  // The open sheet follows the live list, so a session that ends meanwhile loses its Stop action.
  const selected = $derived(picked && (all?.find((row) => row.advisor_session_id === picked!.advisor_session_id) ?? picked));
  let aboutOpen = $state(false);

  let stopTarget = $state<AdvisorSessionRow | null>(null);
  let stopOpen = $state(false);
  const stop = advisorCloseMutation({
    onSuccess: (data) => {
      toast.success("Advisor stopped; the agent that asked was told");
      stopOpen = false;
      if (picked?.advisor_session_id === data.advisor_session_id) picked = { ...picked, status: data.status, busy: false, close_reason: data.close_reason, closed_at: data.closed_at };
    },
  });
</script>

<PageShell title="Advisor" verdict={health.data && !health.isError ? advisorVerdict(health.data) : null} width="wide" inlineActions>
  {#snippet actions()}<IconAction label="About the advisor" onclick={() => (aboutOpen = true)}><Info aria-hidden="true" /></IconAction>{/snippet}

  {#if health.isError && !list.isError}<StateBlock state={health.data ? "stale" : "error"} cause={health.error} message={`Could not check the advisor: ${health.error.message}`} onRetry={() => void health.refetch()} retryLabel="Retry advisor health" />{/if}
  {#if health.data?.daemon?.error}<Notice tone="warning" title="The advisor reports a problem" description={health.data.daemon.error} />{/if}

  {#if list.isPending || all?.length || filterState.active}
    <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search agents, hosts, models" {count}>
      {#snippet filters()}
        {#if phone.current}<FilterMenu active={status ? 1 : 0} onClear={() => (filterState.values.status = "")}><FilterOptions label="Show" options={views} value={status} onChange={(value) => (filterState.values.status = value)} /></FilterMenu>
        {:else}<SegmentedControl label="Sessions shown" options={views} value={status} onChange={(value) => (filterState.values.status = value)} />{/if}
      {/snippet}
    </Toolbar>
  {/if}

  <AdvisorTable {rows} loading={list.isPending} error={list.error ?? null} filtered={filterState.active} onRetry={() => { void list.refetch(); if (health.isError) void health.refetch(); }} onClear={() => filterState.clear()} onOpen={(row) => { picked = row; detailOpen = true; }} />
</PageShell>

<AdvisorSessionSheet open={detailOpen} row={selected} canReveal={$authStore.can("agent_portal.reveal_transcript")} canManage={$authStore.can("agent_messaging.manage")} onClose={() => (detailOpen = false)} onStop={(row) => { stop.reset(); stopTarget = row; stopOpen = true; }} />
<AdvisorAbout open={aboutOpen} health={health.data} onClose={() => (aboutOpen = false)} />

<ConfirmDialog
  open={stopOpen}
  onClose={() => (stopOpen = false)}
  title="Stop this advisor?"
  description={stopTarget ? `It ends now and ${stopTarget.caller.name ?? "the agent that asked"} is told${stopTarget.busy ? "; the open question counts as failed" : ""}.` : ""}
  confirmLabel="Stop advisor"
  destructive
  busy={stop.isPending}
  error={stop.error?.message}
  onConfirm={() => { if (stopTarget) stop.mutate(stopTarget.advisor_session_id); }}
/>
