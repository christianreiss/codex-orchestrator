<script lang="ts">
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import Plus from "@lucide/svelte/icons/plus";
  import Settings from "@lucide/svelte/icons/settings";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import FolderKanban from "@lucide/svelte/icons/folder-kanban";
  import { PageShell, Toolbar, DataTable, StateBlock } from "#lib/components/page/index.ts";
  import ScrollText from "@lucide/svelte/icons/scroll-text";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import NewProjectDialog from "#lib/components/projects/NewProjectDialog.svelte";
  import ModuleOffNotice from "#lib/components/feedback/ModuleOffNotice.svelte";
  import ProjectSettingsSheet from "#lib/components/projects/ProjectSettingsSheet.svelte";
  import { PROJECT_SORTS, visibleProjects, type ProjectSort } from "#lib/components/projects/project-list.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { ApiError } from "#lib/api/client.ts";
  import { deleteProject, fetchProjects, fetchProjectsState, projectKeys, updateProjectsState } from "#lib/api/projects.ts";
  import type { ProjectSummary } from "#lib/api/types.ts";

  const qc = useQueryClient();
  let dialogOpen = $state(false);
  // `?settings=1` (the board's switched-off state links here) opens the module settings once.
  let settingsOpen = $state(page.url.searchParams.get("settings") === "1");
  let confirmOpen = $state(false);
  let projectToDelete = $state<ProjectSummary | null>(null);
  const filterState = new UrlFilters({ q: "", sort: "updated", archived: "" });
  const search = $derived(filterState.values.q);
  const sort = $derived<ProjectSort>(PROJECT_SORTS.some((option) => option.value === filterState.values.sort) ? (filterState.values.sort as ProjectSort) : "updated");
  // The admin list returns archived projects too, because the console is where you find one again.
  // Hidden by default so a finished project stops competing with live work.
  const showArchived = $derived(filterState.values.archived === "1");

  const stateQuery = createQuery(() => ({ queryKey: projectKeys.state, queryFn: fetchProjectsState }));
  const listQuery = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects }));

  const stateMutation = createMutation(() => ({
    mutationFn: (enabled: boolean) => updateProjectsState(enabled),
    onMutate: async (enabled) => {
      await qc.cancelQueries({ queryKey: projectKeys.state });
      const previous = qc.getQueryData(projectKeys.state);
      qc.setQueryData(projectKeys.state, (prev: unknown) => (prev && typeof prev === "object" ? { ...(prev as object), enabled } : { enabled }));
      return { previous };
    },
    onError: (err, _v, context) => {
      if (context?.previous !== undefined) qc.setQueryData(projectKeys.state, context.previous);
      toast.error(err instanceof ApiError ? err.message : "Could not update module state");
    },
    onSuccess: () => { toast.success("Module state updated"); void qc.invalidateQueries({ queryKey: projectKeys.list }); },
    onSettled: () => void qc.invalidateQueries({ queryKey: projectKeys.state }),
  }));

  const deleteMutation = createMutation(() => ({
    mutationFn: (project: ProjectSummary) => deleteProject(project.slug),
    onSuccess: (_data, project) => {
      toast.success(`Deleted project ${project.slug}`);
      confirmOpen = false;
      projectToDelete = null;
      void qc.invalidateQueries({ queryKey: projectKeys.list });
      void qc.removeQueries({ queryKey: projectKeys.detail(project.slug) });
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : "Could not delete project"),
  }));

  const enabled = $derived((stateQuery.data?.enabled ?? false) === true);
  const projects = $derived(listQuery.data?.projects ?? []);
  const archivedCount = $derived(projects.filter((p) => p.archived_at).length);
  const rows = $derived(visibleProjects(projects, { query: search, showArchived, sort }));
  const deleteTitle = $derived(projectToDelete?.title || projectToDelete?.slug || "this project");

  const canCreate = $derived($authStore.can("projects.manage"));
  // Why "New project" cannot be used: a missing capability, or the module being off. Not while the state still loads.
  const createBlocked = $derived(
    !canCreate ? readOnlyReason("projects.manage").replace("Changing this", "Creating a project")
      : stateQuery.data && !enabled ? "Turn on project coordination first (the switch above)." : null,
  );

  function clearDialogParam(): void {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const url = new URL(page.url.href);
    url.searchParams.delete("dialog");
    void goto(url, { replace: true, reset: false });
  }

  // `?dialog=new` (from the command palette) opens the dialog once the module state is known.
  let handledDisabledRequest = $state(false);
  $effect(() => {
    const requested = page.url.searchParams.get("dialog") === "new";
    if (!requested) { handledDisabledRequest = false; return; }
    if (!$authStore.can("projects.manage")) {
      if (!handledDisabledRequest) {
        handledDisabledRequest = true;
        toast.info("Creating a project needs projects.manage.");
        clearDialogParam();
      }
      return;
    }
    if (stateQuery.isLoading || stateQuery.isError || !stateQuery.data) return;
    if (enabled) { dialogOpen = true; return; }
    if (!handledDisabledRequest) {
      handledDisabledRequest = true;
      toast.info("Enable Project coordination before creating a project.");
      clearDialogParam();
    }
  });
</script>

<PageShell
  title="Projects"
  description="Shared workspaces agents coordinate through."
  toggle={{
    label: "Enable project coordination",
    checked: enabled,
    disabled: !stateQuery.data || stateQuery.isError || stateQuery.isLoading || stateMutation.isPending || !$authStore.can("projects.manage"),
    disabledReason: canCreate ? undefined : readOnlyReason("projects.manage"),
    onChange: (next) => stateMutation.mutate(next),
  }}
>
  {#snippet actions()}
    <Button variant="outline" href={resolve("project-changelog")}><ScrollText class="h-4 w-4" /> Changelog</Button>
    <Button variant="outline" size="icon" aria-label="Project settings" onclick={() => (settingsOpen = true)}><Settings class="h-4 w-4" /></Button>
    <Button onclick={() => (dialogOpen = true)} disabled={!canCreate || !enabled || stateQuery.isError || !stateQuery.data} title={createBlocked ?? undefined}><Plus class="h-4 w-4" /> New project</Button>
  {/snippet}

  {#if stateQuery.isError}<StateBlock state={stateQuery.data ? "stale" : "error"} cause={stateQuery.error} message={`Project coordination state unavailable: ${stateQuery.error.message}.`} description={stateQuery.data ? "Existing list data may be stale." : undefined} onRetry={() => stateQuery.refetch()} retryLabel="Retry coordination state" />{/if}
  {#if stateMutation.isError}<p role="alert" class="text-body-sm text-destructive">{stateMutation.error.message}</p>{/if}
  <Toolbar bind:search={filterState.values.q} filtersActive={search.trim() !== ""} onClearFilters={() => { filterState.values.q = ""; }} searchPlaceholder="Search projects" count={`${rows.length} of ${projects.length} projects`}>
    {#snippet filters()}
      {#if archivedCount > 0}
        <label class="flex cursor-pointer items-center gap-2 text-body-sm text-muted-foreground">
          <Checkbox checked={showArchived} onCheckedChange={(next) => { filterState.values.archived = next ? "1" : ""; }} aria-label="Show archived projects" />
          Show archived ({archivedCount})
        </label>
      {/if}
      <SimpleSelect class="w-44" aria-label="Sort projects" bind:value={filterState.values.sort} options={PROJECT_SORTS} />
    {/snippet}
  </Toolbar>

  {#if stateQuery.data && !enabled}
    <ModuleOffNotice>Project coordination is off. Agents cannot create or update projects; the list stays readable. Turn it on with the switch above.</ModuleOffNotice>
  {/if}
  <div>
    <DataTable
      items={listQuery.data ? rows : undefined}
      loading={listQuery.isLoading}
      error={listQuery.isError ? (listQuery.error instanceof ApiError ? listQuery.error : "Could not load projects") : null}
      onRetry={() => void listQuery.refetch()}
      key={(project) => project.slug}
      filtered={search.trim() !== "" || !showArchived && archivedCount > 0}
      onClearFilters={() => { filterState.values.q = ""; filterState.values.archived = "1"; }}
      emptyIcon={FolderKanban}
      emptyTitle="No projects yet"
      emptyDescription="Projects are shared workspaces agents coordinate through."
      caption="Projects"
    >
      {#snippet emptyAction()}
        <Button variant="outline" disabled={!canCreate || !enabled} title={createBlocked ?? undefined} onclick={() => (dialogOpen = true)}><Plus class="h-4 w-4" /> Create project</Button>
        {#if createBlocked}<p class="mt-2 text-body-sm text-muted-foreground">{createBlocked}</p>{/if}
      {/snippet}
      {#snippet head()}
        <Table.Head>Project</Table.Head>
        <Table.Head class="whitespace-nowrap">Open reports</Table.Head>
        <Table.Head class="hidden sm:table-cell">Updated</Table.Head>
        <Table.Head class="w-10"><span class="sr-only">Actions</span></Table.Head>
      {/snippet}
      {#snippet row(project: ProjectSummary)}
        <Table.Row>
          <Table.Cell>
            <a href={resolve(`projects/${encodeURIComponent(project.slug)}`)} class="font-medium hover:text-primary hover:underline">{project.title || project.slug}</a>
            {#if project.archived_at}<Badge variant="outline" class="ml-2">Archived</Badge>{/if}
            {#if project.title && project.title !== project.slug}<code class="block truncate text-caption text-muted-foreground">{project.slug}</code>{/if}
            {#if project.description}<p class="max-w-prose truncate text-body-sm text-muted-foreground">{project.description}</p>{/if}
          </Table.Cell>
          <!-- Open bugs, issues and features wait on someone's decision (D-16); zero shows nothing. -->
          <Table.Cell class="tabular-nums">
            {#if (project.open_reports ?? 0) > 0}
              <a href={resolve(`projects/${encodeURIComponent(project.slug)}/reports`)} class="underline-offset-4 hover:text-primary hover:underline" aria-label={`${project.open_reports} open ${project.open_reports === 1 ? "report" : "reports"} in ${project.title || project.slug}`}>{project.open_reports}</a>
            {/if}
          </Table.Cell>
          <Table.Cell class="hidden whitespace-nowrap text-muted-foreground sm:table-cell"><Timestamp value={project.updated_at} fallback="—" /></Table.Cell>
          <Table.Cell class="text-right">
            <RowActions
              label={`Actions for ${project.title || project.slug}`}
              actions={[{ label: "Delete project", icon: Trash2, destructive: true, onClick: () => { projectToDelete = project; confirmOpen = true; } }]}
            />
          </Table.Cell>
        </Table.Row>
      {/snippet}
    </DataTable>
  </div>
</PageShell>

<NewProjectDialog bind:open={dialogOpen} onOpenChange={(next) => { dialogOpen = next; if (!next) clearDialogParam(); }} />
<ProjectSettingsSheet bind:open={settingsOpen} />

<ConfirmDialog
  bind:open={confirmOpen}
  title="Delete project?"
  description={`This permanently removes ${deleteTitle} and all of its notes, board cards, files, and reports.`}
  confirmLabel="Delete project"
  destructive
  busy={deleteMutation.isPending}
  error={deleteMutation.error?.message}
  onClose={() => { if (!deleteMutation.isPending && !confirmOpen) projectToDelete = null; }}
  onConfirm={() => { if (projectToDelete) deleteMutation.mutate(projectToDelete); }}
/>
