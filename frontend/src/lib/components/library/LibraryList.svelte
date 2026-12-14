<script lang="ts">
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  /**
   * The one list for every named Library document: search first, then the
   * table, with a single "New …" action. Skills add a secondary import action.
   */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import Download from "@lucide/svelte/icons/download";
  import ArchiveRestore from "@lucide/svelte/icons/archive-restore";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { relativeTime } from "#lib/utils/format.ts";
  import { DataTable, Toolbar } from "#lib/components/page/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import CreateDocumentSheet from "./CreateDocumentSheet.svelte";
  import SkillSourceSheet from "./SkillSourceSheet.svelte";
  import { libraryDocHref, type DocListConfig, type LibraryRow } from "./library-types";
  import { loadFailure } from "#lib/api/access-denied.ts";

  let { config }: { config: DocListConfig } = $props();

  const qc = useQueryClient();
  const query = createQuery(
    () => ({ queryKey: [...config.listKey], queryFn: () => config.load() }),
  );

  const canManage = $derived($authStore.can("content.manage"));
  // A deleted document is not served to any host, so the list and its count are the live set; a
  // toggle brings the deleted ones back into view, where Restore is one click.
  const all = $derived(query.data ?? []);
  const items = $derived(all.filter((row) => !row.deleted));
  const deletedCount = $derived(all.length - items.length);
  const filterState = new UrlFilters({ q: "", deleted: "" });
  const search = $derived(filterState.values.q);
  const showDeleted = $derived(filterState.values.deleted === "1");
  const shown = $derived(showDeleted ? all : items);
  let createOpen = $state(false);
  let importOpen = $state(false);
  let deleteTarget = $state<LibraryRow | null>(null);
  let deleteOpen = $state(false);

  const filtered = $derived.by(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return shown;
    return shown.filter((row) => [row.name, row.slug, row.description].some((value) => value?.toLowerCase().includes(needle)));
  });

  type SortKey = "name" | "source" | "updated";
  let sortKey = $state<SortKey>("name");
  let sortDir = $state<"asc" | "desc">("asc");
  function onSort(key: SortKey) {
    if (sortKey === key) sortDir = sortDir === "asc" ? "desc" : "asc";
    else [sortKey, sortDir] = [key, "asc"];
  }
  const sorted = $derived.by(() => {
    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      let cmp = 0;
      if (sortKey === "name") cmp = a.name.localeCompare(b.name);
      else if (sortKey === "source") cmp = (a.status?.label ?? "").localeCompare(b.status?.label ?? "");
      else cmp = (a.updatedAt ?? "").localeCompare(b.updatedAt ?? "");
      return (cmp || a.slug.localeCompare(b.slug)) * dir;
    });
  });

  const remove = createMutation(() => ({
    mutationFn: (slug: string) => config.remove(slug),
    onSuccess: (_data, slug) => {
      toast.success(`${config.singular[0]!.toUpperCase()}${config.singular.slice(1)} "${slug}" deleted`);
      void qc.invalidateQueries({ queryKey: [...config.invalidateKey] });
      deleteOpen = false;
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : `Failed to delete ${config.singular}`),
  }));

  const restore = createMutation(() => ({
    mutationFn: (slug: string) => config.restore(slug),
    onSuccess: (_data, slug) => {
      toast.success(`${config.singular[0]!.toUpperCase()}${config.singular.slice(1)} "${slug}" restored`);
      void qc.invalidateQueries({ queryKey: [...config.invalidateKey] });
    },
    onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : `Failed to restore ${config.singular}`),
  }));

  const plural = $derived(config.id === "output-styles" ? "reply styles" : config.id);
  const liveShown = $derived(sorted.filter((row) => !row.deleted).length);
  const count = $derived(
    search.trim() ? `${liveShown} of ${items.length}` : `${items.length} ${items.length === 1 ? config.singular : plural}`,
  );
  const href = (row: LibraryRow) => resolve(libraryDocHref(config.id, row.slug).slice(1));
</script>

<div class="space-y-3">
  <Toolbar bind:search={filterState.values.q} filtersActive={filterState.active} onClearFilters={() => filterState.clear()} searchPlaceholder={`Search ${plural} by name or description`} {count}>
    {#snippet filters()}
      {#if deletedCount > 0 || showDeleted}
        <label class="flex min-h-9 items-center gap-2 text-body-sm">
          <Checkbox checked={showDeleted} onCheckedChange={(on) => (filterState.values.deleted = on ? "1" : "")} />
          Show deleted{deletedCount > 0 ? ` (${deletedCount})` : ""}
        </label>
      {/if}
    {/snippet}
    {#snippet actions()}
      <Button variant="outline" size="icon" aria-label="Refresh" disabled={query.isFetching} onclick={() => void query.refetch()}>
        <RefreshCw class={query.isFetching ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
      </Button>
      {#if config.id === "skills"}
        <Button variant="outline" onclick={() => (importOpen = true)}>
          <Download class="h-4 w-4" />
          Import from repository
        </Button>
      {/if}
      {#if canManage}
        <Button onclick={() => (createOpen = true)}>
          <Plus class="h-4 w-4" />
          New {config.singular}
        </Button>
      {/if}
    {/snippet}
  </Toolbar>

  <DataTable
    items={sorted}
    loading={query.isLoading}
    error={query.isError ? loadFailure(query.error) : null}
    onRetry={() => void query.refetch()}
    key={(row) => row.slug}
    filtered={search.trim() !== ""}
    onClearFilters={() => filterState.clear()}
    emptyTitle={`No ${plural} yet`}
    emptyDescription={config.emptyDescription}
    caption={`${plural} list`}
  >
    {#snippet emptyAction()}
      {#if canManage}<Button variant="outline" onclick={() => (createOpen = true)}><Plus class="h-4 w-4" />New {config.singular}</Button>{/if}
    {/snippet}
    {#snippet head()}
      <SortableHead label="Name" active={sortKey === "name"} dir={sortDir} onclick={() => onSort("name")} />
      <SortableHead label="Source" active={sortKey === "source"} dir={sortDir} onclick={() => onSort("source")} />
      <SortableHead label="Updated" active={sortKey === "updated"} dir={sortDir} onclick={() => onSort("updated")} />
      <Table.Head class="w-10"><span class="sr-only">Actions</span></Table.Head>
    {/snippet}
    {#snippet row(item)}
      <Table.Row>
        <Table.Cell class="max-w-0 min-w-48">
          <a href={href(item)} class="font-medium hover:underline">{item.name}</a>
          {#if item.name !== item.slug}<span class="ml-2 font-mono text-caption text-muted-foreground">{item.slug}</span>{/if}
          {#if item.description}<div class="truncate text-body-sm text-muted-foreground">{item.description}</div>{/if}
        </Table.Cell>
        <Table.Cell>{#if item.status}<Badge variant={item.status.variant}>{item.status.label}</Badge>{/if}</Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">
          {item.updatedAt ? relativeTime(item.updatedAt) : "—"}
        </Table.Cell>
        <Table.Cell class="text-right">
          <RowActions
            label={`Actions for ${item.name}`}
            actions={[
              { label: "Open", icon: ExternalLink, onClick: () => void goto(href(item)) },
              ...(item.deleted
                ? [{
                    label: `Restore ${config.singular}`,
                    icon: ArchiveRestore,
                    disabled: !canManage || item.locked || restore.isPending,
                    reason: !canManage ? "Needs content.manage" : item.locked ? "Managed or synchronized, so it cannot be restored here" : undefined,
                    onClick: () => restore.mutate(item.slug),
                  }]
                : []),
              {
                label: `Delete ${config.singular}`,
                icon: Trash2,
                destructive: true,
                disabled: item.locked || !canManage || item.deleted,
                reason: !canManage
                  ? "Needs content.manage"
                  : item.locked
                    ? "Managed or synchronized, so it cannot be deleted here"
                    : item.deleted
                      ? "Already deleted"
                      : undefined,
                onClick: () => ((deleteTarget = item), (deleteOpen = true)),
              },
            ]}
          />
        </Table.Cell>
      </Table.Row>
    {/snippet}
  </DataTable>
</div>

<CreateDocumentSheet bind:open={createOpen} {config} />
{#if config.id === "skills"}<SkillSourceSheet bind:open={importOpen} />{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${config.singular}`}
  description={`${deleteTarget?.slug ?? ""}: ${config.deleteNote}`}
  confirmLabel={`Delete ${config.singular}`}
  destructive
  busy={remove.isPending}
  onConfirm={() => { if (deleteTarget) remove.mutate(deleteTarget.slug); }}
/>
