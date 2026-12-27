<script lang="ts">
  /** Every project: which one waits for you, what is open in it and when something last happened there. */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { createQuery } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Plus from "@lucide/svelte/icons/plus";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import { DataTable, FilterMenu, FilterOptions, IconAction, PageShell, ReadOnly, StateBlock, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import DeleteProject from "#lib/components/projects/DeleteProject.svelte";
  import NewProjectSheet from "#lib/components/projects/NewProjectSheet.svelte";
  import ProjectAboutSheet from "#lib/components/projects/ProjectAboutSheet.svelte";
  import ProjectModuleNotice from "#lib/components/projects/ProjectModuleNotice.svelte";
  import ProjectSettingsSheet from "#lib/components/projects/ProjectSettingsSheet.svelte";
  import { PROJECT_MODULES } from "#lib/components/projects/project-modules.ts";
  import { GROUP_LABELS, PROJECT_SORTS, projectRows, slugBeside, waitingByProject, type ProjectRow, type ProjectSort } from "#lib/components/projects/project-list.ts";
  import { errorText, loadFailure, sharedDenial } from "#lib/api/access-denied.ts";
  import { inboxQueryOptions } from "#lib/api/board.ts";
  import { fetchProjects, fetchProjectsState, projectKeys } from "#lib/api/projects.ts";
  import type { ProjectSummary } from "#lib/api/types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  // `?settings=1` (the board's switched-off state links here) opens the module settings once.
  let settingsOpen = $state(page.url.searchParams.get("settings") === "1");
  let newOpen = $state(false);
  let deleteOpen = $state(false);
  let aboutOpen = $state(false);
  let target = $state<ProjectSummary | null>(null);

  const filterState = new UrlFilters({ q: "", sort: "updated", archived: "" });
  const sort = $derived<ProjectSort>(filterState.values.sort === "title" ? "title" : "updated");
  const showArchived = $derived(filterState.values.archived === "1");

  const stateQuery = createQuery(() => ({ queryKey: projectKeys.state, queryFn: fetchProjectsState }));
  const listQuery = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects }));
  const inbox = createQuery(() => inboxQueryOptions($authStore.can("projects.participate")));
  const refusal = $derived(sharedDenial([stateQuery, listQuery]));

  const enabled = $derived(stateQuery.data?.enabled === true);
  const projects = $derived(listQuery.data?.projects ?? []);
  /** Nothing to search, and the empty list itself offers "New project", so the header does not say it a second time. */
  const nothingYet = $derived(listQuery.isSuccess && projects.length === 0);
  const archivedCount = $derived(projects.filter((project) => project.archived_at).length);
  const rows = $derived(projectRows(projects, { query: filterState.values.q, showArchived, sort, waiting: waitingByProject(inbox.data) }));
  const searching = $derived(filterState.values.q.trim() !== "");
  const grouped = $derived(new Set(rows.map((row) => row.group)).size > 1);
  const described = $derived(rows.some(({ project }) => project.description));
  const occupied = $derived(rows.some(({ project, waiting }) => waiting || project.open_reports));

  const canCreate = $derived($authStore.can("projects.manage"));
  /** Why "New project" cannot be used while the module is off. Nothing is said while its state still loads. */
  const createBlocked = $derived(stateQuery.data && !enabled ? "Turn on project coordination first." : undefined);
  const createDisabled = $derived(!enabled || stateQuery.isError || !stateQuery.data);

  const pathOf = (project: ProjectSummary, tab = "") => resolve(`projects/${encodeURIComponent(project.slug)}${tab}`);
  const nameOf = (project: ProjectSummary) => project.title || project.slug;
  const reportsOf = (project: ProjectSummary) => project.open_reports ?? 0;
  function open(event: MouseEvent, project: ProjectSummary): void {
    // Links and buttons inside the row keep their own behaviour.
    if (!(event.target as HTMLElement).closest("a,button")) void goto(pathOf(project));
  }

  function clearDialogParam(): void {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const url = new URL(page.url.href);
    url.searchParams.delete("dialog");
    void goto(url, { replace: true, reset: false });
  }

  // `?dialog=new` (from the command palette) opens the sheet once the module state is known.
  let refused = $state(false);
  $effect(() => {
    if (page.url.searchParams.get("dialog") !== "new") { refused = false; return; }
    if (canCreate && (stateQuery.isLoading || stateQuery.isError || !stateQuery.data)) return;
    if (canCreate && enabled) { newOpen = true; return; }
    if (refused) return;
    refused = true;
    toast.info(canCreate ? "Enable Project coordination before creating a project." : "Creating a project needs projects.manage.");
    clearDialogParam();
  });
</script>

{#snippet menu(project: ProjectSummary)}
  <RowActions
    label={`Actions for ${nameOf(project)}`}
    actions={[
      { label: "Edit details", icon: Pencil, onClick: () => { target = project; aboutOpen = true; } },
      { label: "Delete project", icon: Trash2, destructive: true, disabled: !canCreate, reason: canCreate ? undefined : readOnlyReason("projects.manage"), onClick: () => { target = project; deleteOpen = true; } },
    ]}
  />
{/snippet}
{#snippet newProject()}{#if canCreate}<Button onclick={() => (newOpen = true)} disabled={createDisabled} title={createBlocked}><Plus class="h-4 w-4" aria-hidden="true" />New project</Button>{/if}{/snippet}

<PageShell title="Projects" width="wide" inlineActions>
  {#snippet actions()}
    {#if !refusal}
      <IconAction label="Project settings" onclick={() => (settingsOpen = true)}><Settings2 aria-hidden="true" /></IconAction>
      {#if !nothingYet}{@render newProject()}{/if}
    {/if}
  {/snippet}

  {#if refusal}
    <StateBlock state="denied" capability={refusal.capability} />
  {:else}
    {#if !canCreate}<ReadOnly needs="projects.manage" />{/if}
    <!-- While the list itself cannot be read, its own line says so and its Retry asks for both. -->
    {#if stateQuery.isError && !listQuery.isError}<StateBlock state={stateQuery.data ? "stale" : "error"} cause={stateQuery.error} message={`${PROJECT_MODULES.coordination.unavailable}: ${errorText(stateQuery.error)}`} onRetry={() => void stateQuery.refetch()} retryLabel={PROJECT_MODULES.coordination.retry} />{/if}
    <ProjectModuleNotice module="coordination" />

    {#if listQuery.isPending || projects.length > 0 || searching}
      <Toolbar bind:search={filterState.values.q} filtersActive={searching} onClearFilters={() => { filterState.values.q = ""; }} searchPlaceholder="Search projects" count={searching && listQuery.data ? `${rows.length} of ${projects.filter((project) => showArchived || !project.archived_at).length}` : undefined}>
        {#snippet filters()}
          <FilterMenu active={showArchived ? 1 : 0} onClear={() => { filterState.values.archived = ""; }}>
            {#if archivedCount > 0}<FilterOptions label="Show" options={[{ value: "archived", label: "Show archived projects", amount: archivedCount }]} value={showArchived ? ["archived"] : []} onChange={() => { filterState.values.archived = showArchived ? "" : "1"; }} />{/if}
            <FilterOptions label="Order" options={PROJECT_SORTS} value={sort} onChange={(next) => { filterState.values.sort = next; }} />
          </FilterMenu>
        {/snippet}
      </Toolbar>
    {/if}

    <DataTable
      items={listQuery.data ? rows : undefined}
      loading={listQuery.isLoading}
      error={listQuery.isError ? loadFailure(listQuery.error, "Could not load projects") : null}
      onRetry={() => { void listQuery.refetch(); if (stateQuery.isError) void stateQuery.refetch(); }}
      key={(row) => row.project.slug}
      filtered={searching || (!showArchived && archivedCount > 0)}
      onClearFilters={() => { filterState.values.q = ""; filterState.values.archived = "1"; }}
      emptyTitle="No projects yet"
      emptyDescription="A project gives agents one board, its documents and a changelog to share."
      caption="Projects"
      group={grouped ? (row) => ({ id: row.group, label: GROUP_LABELS[row.group] }) : undefined}
      columns={3 + Number(described) + Number(occupied)}
    >
      {#snippet emptyAction()}{@render newProject()}{/snippet}
      {#snippet head()}
        <Table.Head class={described ? "w-1/4" : undefined}>Project</Table.Head>
        {#if described}<Table.Head class="max-md:hidden">About</Table.Head>{/if}
        {#if occupied}<Table.Head class="w-56">Open</Table.Head>{/if}
        <Table.Head class="w-36">Last change</Table.Head>
        <Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>
      {/snippet}
      {#snippet row({ project, waiting }: ProjectRow)}
        <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => open(event, project)} data-project={project.slug}>
          <Table.Cell class="max-w-[40rem] py-2.5">
            <span class="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
              <a href={pathOf(project)} class="min-w-0 rounded-sm font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring">{nameOf(project)}</a>
              {#if slugBeside(project)}<code class="min-w-0 truncate font-mono text-caption font-normal text-muted-foreground">{project.slug}</code>{/if}
              {#if project.archived_at && !grouped}<span class="text-body-sm text-muted-foreground">Archived</span>{/if}
            </span>
          </Table.Cell>
          {#if described}<Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground max-md:hidden" title={project.description || undefined}>{project.description}</Table.Cell>{/if}
          {#if occupied}<Table.Cell class="whitespace-nowrap text-body-sm">
            <span class="flex items-center gap-x-4">
              {#if waiting}<a href={pathOf(project, "/board?waiting=me")} class="rounded-sm font-medium text-warning outline-hidden focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${waiting} ${waiting === 1 ? "question waits" : "questions wait"} for you in ${nameOf(project)}`}>{waiting === 1 ? "1 question" : `${waiting} questions`} for you</a>{/if}
              {#if reportsOf(project)}<a href={pathOf(project, "/reports")} class="rounded-sm text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${reportsOf(project)} open ${reportsOf(project) === 1 ? "report" : "reports"} in ${nameOf(project)}`}>{reportsOf(project)} {reportsOf(project) === 1 ? "report" : "reports"}</a>{/if}
            </span>
          </Table.Cell>{/if}
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={project.updated_at} fallback="—" /></Table.Cell>
          <Table.Cell class="py-0"><span class="row-actions justify-end">{@render menu(project)}</span></Table.Cell>
        </Table.Row>
      {/snippet}
      {#snippet phone({ project, waiting }: ProjectRow)}
        <div class="flex items-start gap-2">
          <div class="min-w-0 flex-1">
            <a href={pathOf(project)} class="min-h-6 rounded-sm font-medium outline-hidden [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">{nameOf(project)}</a>
            <div class="fact-line mt-0.5 text-body-sm text-muted-foreground">
              {#if waiting}<span class="font-medium text-warning">{waiting === 1 ? "1 question" : `${waiting} questions`} for you</span>{/if}
              {#if project.archived_at && !grouped}<span>Archived</span>{/if}
              {#if reportsOf(project)}<span>{reportsOf(project)} {reportsOf(project) === 1 ? "report" : "reports"}</span>{/if}
              {#if project.updated_at}<span><Timestamp value={project.updated_at} /></span>{/if}
            </div>
          </div>
          <span class="relative z-10 -my-1.5 flex shrink-0 items-center">{@render menu(project)}</span>
        </div>
      {/snippet}
    </DataTable>
  {/if}
</PageShell>

<NewProjectSheet bind:open={newOpen} onOpenChange={(next) => { if (!next) clearDialogParam(); }} />
<ProjectSettingsSheet bind:open={settingsOpen} />
{#if target}
  {#key target.slug}
    <ProjectAboutSheet slug={target.slug} bind:open={aboutOpen} />
    <DeleteProject slug={target.slug} title={target.title} bind:open={deleteOpen} />
  {/key}
{/if}
