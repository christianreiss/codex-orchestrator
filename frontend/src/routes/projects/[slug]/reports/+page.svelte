<script lang="ts">
  /** What agents and people report about this project. It opens with what still needs a decision; a report opens beside the list, its next step in reach. */
  import { MediaQuery } from "svelte/reactivity";
  import { createQuery } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import type { Snapshot } from "./$types";
  import BoardText from "#lib/components/board/BoardText.svelte";
  import NewProjectReportDialog from "#lib/components/feedback/NewProjectReportDialog.svelte";
  import ReportInbox from "#lib/components/feedback/ReportInbox.svelte";
  import { FilterMenu, FilterOptions, ListDetail, SegmentedControl, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import ProjectAction from "#lib/components/projects/ProjectAction.svelte";
  import ProjectAddButton from "#lib/components/projects/ProjectAddButton.svelte";
  import ReportSteps from "#lib/components/projects/ReportSteps.svelte";
  import { REPORT_TYPES, REPORT_VIEWS, listReports, needsDecision, reportRow, statusOf, statusWord, typeWord } from "#lib/components/projects/project-reports.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { fetchFeedback, projectKeys } from "#lib/api/projects.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const phone = new MediaQuery("max-width: 639px");
  const slug = $derived(page.params.slug ?? "");
  const canWrite = $derived($authStore.can("projects.manage"));

  // An explicit empty status (`status=`) means every report.
  const filterState = new UrlFilters({ q: "", status: "open", type: "" });
  const f = $derived(filterState.values);
  const narrowed = $derived(Boolean(f.q.trim() || f.type));

  const query = createQuery(() => ({ queryKey: projectKeys.feedback(slug), queryFn: () => fetchFeedback(slug), enabled: slug.length > 0 }));
  const all = $derived(query.data?.feedback ?? []);
  const inView = $derived(listReports(all, f.status, "", ""));
  const shown = $derived(listReports(all, f.status, f.type, f.q));
  const views = $derived(REPORT_VIEWS.map((view) => ({ ...view, amount: view.value === "open" ? (query.data ? all.filter(needsDecision).length : null) : undefined })));

  let newOpen = $state(false);
  let detailOpen = $state(false);
  let selected = $state("");
  const entry = $derived(all.find((candidate) => String(candidate.id) === selected));

  export const snapshot: Snapshot<{ selected: string }> = {
    capture: () => ({ selected }),
    restore: (value) => { selected = value.selected; },
  };
</script>

{#if canWrite}<ProjectAction><ProjectAddButton label="New report" onclick={() => (newOpen = true)} /></ProjectAction>{/if}

{#if query.isPending || all.length > 0 || filterState.active}
  <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search reports" count={narrowed && query.data ? `${shown.length} of ${inView.length}` : undefined}>
    {#snippet filters()}
      {#if !phone.current}<SegmentedControl label="Show reports" options={views} value={f.status} onChange={(status) => (filterState.values.status = status)} />{/if}
      <FilterMenu active={(f.type ? 1 : 0) + (phone.current && f.status !== "open" ? 1 : 0)} onClear={() => { filterState.values.type = ""; if (phone.current) filterState.values.status = "open"; }}>
        {#if phone.current}<FilterOptions label="Status" options={views.map((view) => ({ ...view, amount: view.amount ?? undefined }))} value={f.status} onChange={(status) => (filterState.values.status = status)} />{/if}
        <FilterOptions label="Type" options={[{ value: "", label: "Any type" }, ...REPORT_TYPES]} value={f.type} onChange={(type) => (filterState.values.type = type)} />
      </FilterMenu>
    {/snippet}
  </Toolbar>
{/if}

<ListDetail bind:open={detailOpen} title={entry?.title ?? "Report"} footer={entry && canWrite ? steps : undefined}>
  {#snippet list()}
    <ReportInbox
      items={query.data ? shown.map((row) => reportRow(row, f.status === "")) : undefined}
      loading={query.isLoading}
      error={query.isError ? loadFailure(query.error, "Could not load reports") : null}
      onRetry={() => void query.refetch()}
      selectedId={detailOpen ? selected : ""}
      onSelect={(id) => { selected = id; detailOpen = true; }}
      filtered={all.length > 0}
      onClearFilters={() => filterState.clear()}
      nothingOpen={all.length > 0 && f.status === "open" && !narrowed}
      inProgress={all.filter((row) => statusOf(row) === "acknowledged").length}
      onShowAll={() => (filterState.values.status = "")}
      emptyDescription="Bugs, ideas and test results about this project appear here."
    />
  {/snippet}
  {#snippet detail()}
    {#if entry}
      <p class="mb-4 text-body-sm text-muted-foreground"><span class="font-medium text-foreground">{statusWord(statusOf(entry))}</span> · {typeWord(entry.type)} · Reported <Timestamp value={entry.created_at} fallback="at an unknown time" /></p>
      <BoardText text={entry.body} class="max-w-none" />
    {/if}
  {/snippet}
</ListDetail>
{#snippet steps()}{#if entry}<ReportSteps {slug} {entry} />{/if}{/snippet}

<!-- A new report is the first of all, whatever the list showed before. -->
<NewProjectReportDialog {slug} bind:open={newOpen} onCreated={() => { filterState.values.q = ""; filterState.values.type = ""; filterState.values.status = ""; }} />
