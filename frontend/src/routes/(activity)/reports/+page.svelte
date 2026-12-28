<script lang="ts">
  /** Feedback: what agents and people report about the orchestrator, and what is still open. A report opens beside the list, with its next step in reach. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import type { Snapshot } from "./$types";
  import { IconAction, ListDetail, Notice, PageShell, ReadOnly, rowReport, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import FeedbackSettings from "#lib/components/feedback/FeedbackSettings.svelte";
  import NewReportSheet from "#lib/components/feedback/NewReportSheet.svelte";
  import ReportDetail from "#lib/components/feedback/ReportDetail.svelte";
  import ReportFilters from "#lib/components/feedback/ReportFilters.svelte";
  import ReportInbox from "#lib/components/feedback/ReportInbox.svelte";
  import { DEFAULT_VIEW, feedbackRow, feedbackVerdict } from "#lib/components/feedback/report-model.ts";
  import { feedbackApi, feedbackKeys, type FeedbackFilters } from "#lib/api/feedback.ts";
  import { buildHostLabelMap, hostsForLogsQuery } from "#lib/api/logs.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";

  const PAGE = 25;
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("feedback.manage"));

  // An explicit empty status (`status=`) means every report; without one the list shows what still waits.
  const filterState = new UrlFilters({ q: "", status: DEFAULT_VIEW, type: "", priority: "", component: "", version: "", review: "", delivery: "" });
  const f = $derived(filterState.values);
  let offset = $state(0);
  let selected = $state("");
  let detailOpen = $state(false);
  let detailDirty = $state(false);
  let newOpen = $state(false);
  let settingsOpen = $state(false);

  const listFilters = $derived<FeedbackFilters>({
    version_state: f.version || undefined, review_state: f.review || undefined, delivery_state: f.delivery || undefined,
    query: f.q || undefined, status: f.status || undefined, type: f.type || undefined, priority: f.priority || undefined, component: f.component || undefined, limit: PAGE, offset,
  });
  // A new filter always starts at the first page.
  $effect(() => { void [f.q, f.status, f.type, f.priority, f.component, f.version, f.review, f.delivery]; offset = 0; });
  const narrowed = $derived(Boolean(f.q || f.type || f.priority || f.component || f.version || f.review || f.delivery));

  const stateQuery = createQuery(() => ({ queryKey: feedbackKeys.state, queryFn: feedbackApi.state }));
  const configuration = createQuery(() => ({ queryKey: feedbackKeys.configuration, queryFn: feedbackApi.configuration }));
  const listQuery = createQuery(() => ({ queryKey: feedbackKeys.list(listFilters), queryFn: () => feedbackApi.list(listFilters) }));
  // The same query as the sidebar's count, so the numbers always agree.
  const summaryQuery = createQuery(() => ({ queryKey: [...feedbackKeys.summary], queryFn: () => feedbackApi.summary() }));
  const summary = $derived(summaryQuery.data);
  const detailQuery = createQuery(() => ({ queryKey: feedbackKeys.detail(selected), queryFn: () => feedbackApi.get(selected), enabled: Boolean(selected) }));
  const hosts = createQuery(() => ({ ...hostsForLogsQuery(), enabled: $authStore.can("hosts.read") }));
  const hostNames = $derived(buildHostLabelMap(hosts.data ?? []));
  const names = $derived({ host: (id: string) => hostNames.get(id), me: $authStore.user?.id });
  const rows = $derived(listQuery.data?.feedback?.map((report) => feedbackRow(report, names)));
  const title = $derived(detailQuery.data?.feedback.title ?? rows?.find((row) => row.id === selected)?.title ?? "Report");

  /** No report, or no list: nothing to search or to narrow (INT-7). One somebody works on is behind the filter. */
  const nothing = $derived(!filterState.active && !rows?.length && !listQuery.isPending && !summary?.in_progress);

  const reporting = createMutation(() => ({
    mutationFn: feedbackApi.setEnabled,
    onSuccess: ({ enabled }) => {
      void qc.invalidateQueries({ queryKey: feedbackKeys.all });
      void qc.invalidateQueries({ queryKey: ["agents"] });
      toast.success(enabled ? "Agents can report; they learn about it on their next sync" : "Agents can no longer report; they learn about it on their next sync");
    },
  }));

  function select(id: string) { selected = id; detailOpen = true; }
  export const snapshot: Snapshot<{ offset: number; selected: string }> = {
    capture: () => ({ offset, selected }),
    restore: (value) => { offset = value.offset; selected = value.selected; },
  };
</script>

<PageShell title="Feedback" verdict={summary ? feedbackVerdict(summary, canManage) : null} inlineActions>
  {#snippet actions()}
    <IconAction label="Feedback options" onclick={() => (settingsOpen = true)}><Settings2 aria-hidden="true" /></IconAction>
    {#if canManage}<Button onclick={() => (newOpen = true)}><Plus class="h-4 w-4" aria-hidden="true" />New report</Button>{/if}
  {/snippet}

  {#if !canManage && !listQuery.isError}<ReadOnly needs="feedback.manage" />{/if}
  <!-- A list that fails too already says it: one cause, said once. -->
  {#if stateQuery.isError && !listQuery.isError}<StateBlock state={stateQuery.data ? "stale" : "error"} cause={stateQuery.error} message={`Could not check whether agents may report: ${stateQuery.error.message}`} onRetry={() => void stateQuery.refetch()} />
  {:else if stateQuery.data?.enabled === false}
    <Notice title="Agents cannot report yet" description="People can add reports here at any time.">
      {#snippet action()}{#if canManage}<Button variant="outline" size="sm" disabled={reporting.isPending} onclick={() => reporting.mutate(true)}>Let agents report</Button>{/if}{/snippet}
    </Notice>
  {/if}

  {#if !nothing}<Toolbar bind:search={filterState.values.q} searchPlaceholder="Search reports">
    {#snippet filters()}<ReportFilters bind:values={filterState.values} open={summary ? summary.open + summary.blocked : null} github={configuration.data?.mode === "user"} onClear={() => filterState.clear()} />{/snippet}
  </Toolbar>{/if}

  <ListDetail bind:open={detailOpen} {title} dirty={detailDirty}>
    {#snippet list()}
      <ReportInbox
        items={rows}
        loading={listQuery.isPending}
        error={listQuery.error}
        onRetry={() => void listQuery.refetch()}
        selectedId={detailOpen ? selected : ""}
        onSelect={select}
        filtered={narrowed || !["", DEFAULT_VIEW].includes(f.status)}
        onClearFilters={() => filterState.clear()}
        nothingOpen={f.status === DEFAULT_VIEW && !narrowed}
        inProgress={summary?.in_progress}
        onShowAll={() => (filterState.values.status = "")}
        emptyDescription={`Bugs and ideas about ${PRODUCT_NAME} itself appear here.`}
      >
        {#snippet footer()}
          {#if offset > 0 || listQuery.data?.next_offset != null}
            <nav class="mt-3 flex items-center justify-between gap-3" aria-label="Pages">
              <span class="text-body-sm text-muted-foreground">Page {Math.floor(offset / PAGE) + 1}</span>
              <span class="flex gap-2">
                <Button variant="outline" size="sm" disabled={offset === 0} onclick={() => (offset = Math.max(0, offset - PAGE))}>Previous</Button>
                <Button variant="outline" size="sm" disabled={listQuery.data?.next_offset == null} onclick={() => (offset = listQuery.data?.next_offset ?? offset)}>Next</Button>
              </span>
            </nav>
          {/if}
        {/snippet}
      </ReportInbox>
    {/snippet}
    {#snippet detail()}
      {#if selected}<ReportDetail id={selected} {canManage} bind:dirty={detailDirty} onDeleted={() => { detailDirty = false; detailOpen = false; selected = ""; }} />{/if}
    {/snippet}
  </ListDetail>
</PageShell>

<FeedbackSettings bind:open={settingsOpen} {canManage} reporting={stateQuery.data?.enabled} report={rowReport(reporting, stateQuery)} onReporting={(enabled) => reporting.mutate(enabled)} />
<NewReportSheet bind:open={newOpen} onCreated={(id) => { filterState.clear(); select(id); }} />
