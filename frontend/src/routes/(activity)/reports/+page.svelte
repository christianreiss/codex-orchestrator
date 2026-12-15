<script lang="ts">
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import FeedbackSettings from "#lib/components/feedback/FeedbackSettings.svelte";
  import type { Snapshot } from "./$types";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { PageShell, ListDetail, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import FilterSelect from "#lib/components/feedback/FilterSelect.svelte";
  import NewReportDialog from "#lib/components/feedback/NewReportDialog.svelte";
  import ReportDetail from "#lib/components/feedback/ReportDetail.svelte";
  import ReportInbox from "#lib/components/feedback/ReportInbox.svelte";
  import { feedbackRow, type ReportRow } from "#lib/components/feedback/report-model.ts";
  import {
    feedbackApi, feedbackKeys, feedbackPriorities, feedbackStatuses, feedbackTypes,
    type FeedbackFilters,
  } from "#lib/api/feedback.ts";

  const PAGE = 25;
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("feedback.manage"));

  // Filters live in the URL; an explicit empty status (`status=`) means all statuses. The default view
  // is every report still to handle: open ones and blocked ones, which wait for a decision (D-15).
  const DEFAULT_STATUS = "open,blocked";
  const STATUS_GROUPS = [{ value: DEFAULT_STATUS, label: "Open and blocked" }];
  const filterState = new UrlFilters({ q: "", status: DEFAULT_STATUS, type: "", priority: "", component: "", version: "", review: "", delivery: "" });
  const f = filterState.values;
  const search = $derived(f.q);
  const status = $derived(f.status);
  const type = $derived(f.type);
  const priority = $derived(f.priority);
  const component = $derived(f.component);
  const versionState = $derived(f.version);
  const reviewState = $derived(f.review);
  const deliveryState = $derived(f.delivery);
  // The default view lists open and blocked reports; choosing anything else counts as a filter.
  function clearFilters() {
    Object.assign(f, { q: "", status: DEFAULT_STATUS, type: "", priority: "", component: "", version: "", review: "", delivery: "" });
    offset = 0;
  }
  let offset = $state(0);
  let selected = $state("");
  let detailOpen = $state(false);
  let newOpen = $state(false);

  const listFilters = $derived<FeedbackFilters>({
    version_state: versionState || undefined, review_state: reviewState || undefined, delivery_state: deliveryState || undefined,
    query: search || undefined, status: status || undefined, type: type || undefined,
    priority: priority || undefined, component: component || undefined, limit: PAGE, offset,
  });
  const filtered = $derived(Boolean(search || status !== DEFAULT_STATUS || type || priority || component || versionState || reviewState || deliveryState));
  const nothingOpen = $derived(status === DEFAULT_STATUS && !search && !type && !priority && !component && !versionState && !reviewState && !deliveryState);
  let moreOpen = $state(false);
  const showMore = $derived(moreOpen || Boolean(versionState || reviewState || deliveryState));
  // A new filter always starts at the first page.
  $effect(() => { void [search, status, type, priority, component, versionState, reviewState, deliveryState]; offset = 0; });

  const stateQuery = createQuery(() => ({ queryKey: feedbackKeys.state, queryFn: feedbackApi.state }));
  const listQuery = createQuery(
    () => ({ queryKey: feedbackKeys.list(listFilters), queryFn: () => feedbackApi.list(listFilters) }),
  );
  // The same query as the top-bar chip, so the two numbers always agree.
  const summaryQuery = createQuery(() => ({ queryKey: [...feedbackKeys.summary], queryFn: () => feedbackApi.summary() }));
  const openCount = $derived(nothingOpen && summaryQuery.data
    ? `${summaryQuery.data.open} open${summaryQuery.data.blocked > 0 ? ` · ${summaryQuery.data.blocked} ${summaryQuery.data.blocked === 1 ? "needs" : "need"} a decision` : ""}`
    : undefined);
  const enabled = $derived(stateQuery.data?.enabled ?? false);
  const refresh = () => qc.invalidateQueries({ queryKey: feedbackKeys.all });

  const stateMutation = createMutation(() => ({
    mutationFn: feedbackApi.setEnabled,
    onSuccess: () => { void refresh(); void qc.invalidateQueries({ queryKey: ["agents"] }); toast.success("Agent reporting saved; agent instructions update on the next sync"); },
    onError: (e: Error) => toast.error(e.message),
  }));

  const rows = $derived<ReportRow[] | undefined>(listQuery.data?.feedback?.map(feedbackRow));

  function select(id: string) { selected = id; detailOpen = true; }
  export const snapshot: Snapshot<{ offset: typeof offset, selected: typeof selected }> = {
    capture: () => ({ offset, selected }),
    restore: (value) => { offset = value.offset; selected = value.selected; },
  };
</script>

<PageShell
  title="Feedback"
  description="Bugs, missing features and verified improvements for the orchestrator itself."
  toggle={{
    label: "Enable agent reports",
    checked: enabled,
    disabled: !canManage || stateMutation.isPending || stateQuery.isPending,
    disabledReason: canManage ? undefined : readOnlyReason("feedback.manage"),
    onChange: (next) => stateMutation.mutate(next),
  }}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => void refresh()}><RefreshCw class="h-4 w-4" /> Refresh</Button>
    <Button size="sm" disabled={!canManage} title={canManage ? undefined : readOnlyReason("feedback.manage")} onclick={() => (newOpen = true)}><Plus class="h-4 w-4" /> New report</Button>
  {/snippet}

  {#if stateQuery.isError}<StateBlock state={stateQuery.data ? "stale" : "error"} cause={stateQuery.error} message={`Could not load the feedback state: ${stateQuery.error.message}.`} onRetry={() => stateQuery.refetch()} retryLabel="Retry feedback state" />{/if}

  <FeedbackSettings {canManage} reportingEnabled={enabled} />

  <Toolbar bind:search={f.q} searchPlaceholder="Search reports" count={openCount} filtersActive={filtered} onClearFilters={clearFilters}>
    {#snippet filters()}
      <FilterSelect label="Filter status" bind:value={f.status} options={feedbackStatuses} groups={STATUS_GROUPS} allLabel="All statuses" />
      <FilterSelect label="Filter type" bind:value={f.type} options={feedbackTypes} allLabel="All types" />
      <FilterSelect label="Filter priority" bind:value={f.priority} options={feedbackPriorities} allLabel="All priorities" />
      <Button variant={deliveryState === "uncertain" ? "secondary" : "outline"} size="sm" aria-pressed={deliveryState === "uncertain"} onclick={() => (f.delivery = deliveryState === "uncertain" ? "" : "uncertain")}>Needs reconcile</Button>
      <Button variant="ghost" size="sm" aria-expanded={showMore} onclick={() => (moreOpen = !showMore)}>{showMore ? "Fewer filters" : "More filters"}</Button>
      {#if showMore}
        <FilterSelect label="Filter version" bind:value={f.version} options={["old_version", "recent", "unknown"]} allLabel="All versions" />
        <FilterSelect label="Filter review" bind:value={f.review} options={["pending", "needs_retest", "new", "known", "fixed", "discarded", "unclear"]} allLabel="All reviews" />
        <FilterSelect label="Filter delivery" bind:value={f.delivery} options={["local", "pending", "sent", "uncertain", "failed"]} allLabel="All delivery states" />
      {/if}
      <Input bind:value={f.component} placeholder="Component" aria-label="Filter component" class="w-36" />
    {/snippet}
  </Toolbar>

  <ListDetail bind:open={detailOpen} title="Report" description="Evidence, triage and history">
    {#snippet list()}
      <ReportInbox
        items={rows}
        loading={listQuery.isPending}
        error={listQuery.isError ? listQuery.error.message : null}
        onRetry={() => void listQuery.refetch()}
        selectedId={selected}
        onSelect={select}
        {filtered}
        onClearFilters={clearFilters}
        {nothingOpen}
        onShowAll={() => (f.status = "")}
        emptyTitle="No reports yet"
        emptyDescription={enabled ? "Agents and administrators can file reports here." : "Agent reporting is off. Existing reports stay available."}
      >
        {#snippet footer()}
          {#if offset > 0 || listQuery.data?.next_offset != null}
          <div class="mt-2 flex items-center justify-between">
            <Button variant="outline" size="sm" disabled={offset === 0} onclick={() => (offset = Math.max(0, offset - PAGE))}>Previous</Button>
            <span class="text-caption text-muted-foreground">Page {Math.floor(offset / PAGE) + 1}</span>
            <Button variant="outline" size="sm" disabled={listQuery.data?.next_offset == null} onclick={() => (offset = listQuery.data?.next_offset ?? offset)}>Next</Button>
          </div>
          {/if}
        {/snippet}
      </ReportInbox>
    {/snippet}
    {#snippet detail()}
      {#if selected}<ReportDetail id={selected} {canManage} onDeleted={() => { detailOpen = false; selected = ""; }} />{/if}
    {/snippet}
  </ListDetail>
</PageShell>

<NewReportDialog bind:open={newOpen} disabled={!canManage} onCreated={(id) => { f.status = ""; select(id); }} />
