<script lang="ts">
  /** Workflows (pattern "List"): the reusable goals, how each one went last, and a new run of it one click away. */
  import { createQuery, keepPreviousData } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import Play from "@lucide/svelte/icons/play";
  import Plus from "@lucide/svelte/icons/plus";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { workflowsApi, workflowKeys, workflowRunKeys, type WorkflowSummary } from "#lib/api/workflows.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { FilterMenu, FilterOptions, IconAction, PageShell, StateBlock, StatusDot, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import ModuleNotice from "#lib/components/workflows/ModuleNotice.svelte";
  import ObjectList from "#lib/components/workflows/ObjectList.svelte";
  import Pager from "#lib/components/workflows/Pager.svelte";
  import WorkflowTabs from "#lib/components/workflows/WorkflowTabs.svelte";
  import { PagedFilters } from "#lib/components/workflows/paged-filters.svelte.ts";
  import { RUN_TONE, latestRuns, runState } from "#lib/components/workflows/run-state.ts";
  import { workflowModule } from "#lib/components/workflows/workflow-module.svelte.ts";

  const canRead = $derived($authStore.can("workflows.read"));
  const canRun = $derived($authStore.can("workflows.run"));
  const narrowed = new PagedFilters({ q: "", search: "", status: "", cursor: "" });
  const module = workflowModule();

  const list = createQuery(() => ({ queryKey: workflowKeys.list(narrowed.query), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.list(narrowed.query, signal), enabled: canRead, placeholderData: keepPreviousData }));
  // The newest runs say how each workflow went last.
  const runs = createQuery(() => ({ queryKey: workflowRunKeys.list({}), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.runList({}, signal), enabled: canRead }));
  const latest = $derived(latestRuns(runs.data?.items ?? []));
  const refusal = $derived(sharedDenial([list]));

  const nothing = $derived(list.isSuccess && !list.data.items.length && !narrowed.active && !narrowed.values.cursor);
  /** The list never arrived: there is nothing to search either (INT-7). */
  const lost = $derived(list.isError && !list.data && !narrowed.active);
  const items = $derived([...(list.data?.items ?? [])].sort((a, b) => Number(a.status === "archived") - Number(b.status === "archived")));
  const grouped = $derived(new Set(items.map((item) => item.status)).size > 1);
  const definition = (item: WorkflowSummary, query = "") => resolve(`workflows/definitions/${encodeURIComponent(item.slug)}${query}`);
</script>

{#snippet lastRun(item: WorkflowSummary, linked: boolean)}
  {@const run = latest.get(item.workflow_id)}
  {#if run}
    {@const state = runState(run)}
    {#snippet words()}{#if linked && state.dot}<StatusDot state={state.dot} class="translate-y-[-1px]" />{/if}<span class={RUN_TONE[state.tone]}>{state.text}</span><Timestamp value={run.finished_at ?? run.updated_at} />{/snippet}
    {#if linked}<a class="inline-flex min-w-0 items-baseline gap-2 rounded-sm outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" href={resolve(`workflows/runs/${run.run_id}`)} title={run.title}>{@render words()}</a>{:else}{@render words()}{/if}
  {:else}<span>{runs.data ? (runs.data.next_cursor == null ? "Never run" : "No recent run") : "—"}</span>{/if}
{/snippet}

<PageShell title="Workflows" width="wide" inlineActions toggle={module.toggle}>
  {#snippet actions()}{#if module.canManage && !refusal && (!nothing || module.off)}<Button href={resolve("workflows/new")}><Plus class="h-4 w-4" aria-hidden="true" />New workflow</Button>{/if}{/snippet}
  {#if !canRead || refusal}<StateBlock state="denied" message={refusal ? undefined : "Workflows are not available to this account"} capability={refusal?.capability ?? "workflows.read"} />
  {:else}
    <ModuleNotice {module} alone={nothing} failed={list.isError} />
    {#if !(module.off && nothing)}
      <WorkflowTabs />
      {#if !nothing && !lost}<Toolbar bind:search={narrowed.values.q} searchPlaceholder="Search workflows" count={narrowed.found(list.data)}>
        {#snippet filters()}
          <FilterMenu active={narrowed.set("status")} onClear={() => narrowed.clear("status")}>
            <FilterOptions label="Show" options={[{ value: "", label: "All" }, { value: "active", label: "Active" }, { value: "archived", label: "Archived" }]} value={narrowed.values.status} onChange={(value) => (narrowed.values.status = value)} />
          </FilterMenu>
        {/snippet}
      </Toolbar>{/if}
      <ObjectList
        {items} key={(item) => item.workflow_id} name={(item) => item.title} href={(item) => definition(item)}
        group={grouped ? (item) => (item.status === "archived" ? { id: "archived", label: "Archived" } : { id: "active", label: "Active" }) : undefined}
        loading={list.isPending || list.isPlaceholderData} error={list.error} onRetry={() => list.refetch()} filtered={narrowed.active} onClearFilters={() => narrowed.clear()}
        caption="Workflows" columns={2} nameHead="Workflow" nameWidth="w-auto"
        emptyTitle="No workflows created" emptyDescription="A workflow is one goal with its tasks, ready to run again."
      >
        {#snippet emptyAction()}{#if module.canManage}<Button variant="outline" href={resolve("workflows/new")}><Plus class="h-4 w-4" aria-hidden="true" />New workflow</Button>{/if}{/snippet}
        {#snippet after(item)}<span class="max-lg:hidden">{item.summary}</span>{/snippet}
        {#snippet head()}<Table.Head class="w-72">Last run</Table.Head><Table.Head class="w-36 max-md:hidden">Changed</Table.Head>{/snippet}
        {#snippet cells(item)}
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render lastRun(item, true)}</Table.Cell>
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground max-md:hidden"><Timestamp value={item.updated_at} /></Table.Cell>
        {/snippet}
        {#snippet line(item)}{@render lastRun(item, false)}{/snippet}
        {#snippet actions(item)}{#if canRun && !module.off && item.status === "active"}<IconAction label={`New run of ${item.title}`} size="sm" side="left" href={definition(item, "?mode=run")}><Play aria-hidden="true" /></IconAction>{/if}{/snippet}
      </ObjectList>
      <Pager cursor={narrowed.values.cursor} next={list.data?.next_cursor} onPage={(cursor) => (narrowed.values.cursor = cursor)} />
    {/if}
  {/if}
</PageShell>
