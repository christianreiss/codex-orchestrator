<script lang="ts">
  /** One list for every kind of named document: what it is called, what it is for, where it comes from, when it changed. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import ArchiveRestore from "@lucide/svelte/icons/archive-restore";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { DataTable, FilterMenu, FilterOptions, IconAction, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import CreateDocumentSheet from "./CreateDocumentSheet.svelte";
  import SkillSourceSheet from "./SkillSourceSheet.svelte";
  import { capitalized, libraryDocHref, libraryTypeMeta, type DocListConfig, type LibraryRow } from "./library-types";

  type Props = { config: DocListConfig; createOpen: boolean; importOpen: boolean };
  let { config, createOpen = $bindable(), importOpen = $bindable() }: Props = $props();

  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: [...config.listKey], queryFn: () => config.load() }));
  const canManage = $derived($authStore.can("content.manage"));

  // A deleted document is served to no host, so the list is the live set until the filter brings the rest back.
  const all = $derived(query.data ?? []);
  const deletedCount = $derived(all.filter((row) => row.deletedAt).length);
  const filterState = new UrlFilters({ q: "", deleted: "" });
  const showDeleted = $derived(filterState.values.deleted === "1");
  const listed = $derived(showDeleted ? all : all.filter((row) => !row.deletedAt));

  type SortKey = "name" | "source" | "updated";
  let sortKey = $state<SortKey>("name");
  let sortDir = $state<"asc" | "desc">("asc");
  function sortBy(key: SortKey) {
    if (sortKey === key) sortDir = sortDir === "asc" ? "desc" : "asc";
    else [sortKey, sortDir] = [key, key === "updated" ? "desc" : "asc"];
  }
  const needle = $derived(filterState.values.q.trim().toLowerCase());
  const rows = $derived.by(() => {
    const value = (row: LibraryRow) => (sortKey === "name" ? row.name : sortKey === "source" ? (row.source ?? "") : (row.updatedAt ?? ""));
    return listed
      .filter((row) => !needle || [row.name, row.slug, row.description].some((text) => text?.toLowerCase().includes(needle)))
      .sort((a, b) => (value(a).localeCompare(value(b)) || a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug)) * (sortDir === "asc" ? 1 : -1));
  });

  const noun = $derived(capitalized(config.singular));
  let deleteTarget = $state<LibraryRow | null>(null);
  let deleteOpen = $state(false);
  const remove = createMutation(() => ({
    mutationFn: (row: LibraryRow) => config.remove(row.slug),
    onSuccess: (_data, row) => {
      toast.success(`${noun} "${row.name}" deleted`);
      void qc.invalidateQueries({ queryKey: [...config.invalidateKey] });
      deleteOpen = false;
    },
  }));
  const restore = createMutation(() => ({
    mutationFn: (row: LibraryRow) => config.restore(row.slug),
    onSuccess: (_data, row) => {
      toast.success(`${noun} "${row.name}" restored`);
      void qc.invalidateQueries({ queryKey: [...config.invalidateKey] });
    },
  }));

  const href = (row: LibraryRow) => resolve(libraryDocHref(config.id, row.slug).slice(1));
  const ORDERS: ReadonlyArray<{ value: SortKey; label: string }> = [{ value: "name", label: "Name" }, { value: "updated", label: "Last change" }];
  const orders = $derived(config.id === "skills" ? [...ORDERS, { value: "source" as const, label: "Source" }] : ORDERS);

  function open(event: MouseEvent, row: LibraryRow) {
    if (!(event.target as HTMLElement).closest("a,button")) void goto(href(row));
  }
</script>

{#snippet time(row: LibraryRow)}
  {#if row.deletedAt}Deleted <Timestamp value={row.deletedAt} />{:else}<Timestamp value={row.updatedAt} fallback="—" />{/if}
{/snippet}

<!-- Nothing to search in an empty list. -->
{#if query.isPending || all.length > 0 || filterState.active}
  <Toolbar bind:search={filterState.values.q} searchPlaceholder={`Search ${config.plural}`} count={needle ? `${rows.length} of ${listed.length}` : libraryTypeMeta(config.id).claudeOnly ? "Claude only" : undefined}>
    {#snippet filters()}
      <FilterMenu active={showDeleted ? 1 : 0} onClear={() => (filterState.values.deleted = "")}>
        <FilterOptions label="Order" options={orders} value={sortKey} onChange={(key) => { if (key !== sortKey) sortBy(key); }} />
        <FilterOptions label="Also show" options={[{ value: "deleted", label: `Deleted ${config.plural}`, amount: deletedCount }]} value={showDeleted ? ["deleted"] : []} onChange={() => (filterState.values.deleted = showDeleted ? "" : "1")} />
      </FilterMenu>
    {/snippet}
  </Toolbar>
{/if}

<DataTable
  items={rows}
  loading={query.isLoading}
  error={query.isError ? loadFailure(query.error, `Could not load ${config.plural}`) : null}
  onRetry={() => void query.refetch()}
  key={(row) => row.slug}
  filtered={needle !== ""}
  onClearFilters={() => filterState.clear()}
  emptyTitle={`No ${config.plural} yet`}
  emptyDescription={config.emptyDescription}
  caption={capitalized(config.plural)}
>
  {#snippet head()}
    <SortableHead label="Name" active={sortKey === "name"} dir={sortDir} onclick={() => sortBy("name")} class="w-64 xl:w-80" />
    <Table.Head>Purpose</Table.Head>
    {#if config.id === "skills"}<SortableHead label="Source" active={sortKey === "source"} dir={sortDir} onclick={() => sortBy("source")} class="w-32 max-lg:hidden" />{/if}
    <SortableHead label="Changed" active={sortKey === "updated"} dir={sortDir} onclick={() => sortBy("updated")} class="w-36" />
    <Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>
  {/snippet}
  {#snippet row(item)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => open(event, item)}>
      <Table.Cell class="max-w-0">
        <a href={href(item)} title={`${item.name} (${item.slug})`} class={cn("block truncate rounded-sm font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-ring", item.deletedAt && "text-muted-foreground")}>{item.name}</a>
      </Table.Cell>
      <Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground" title={item.description ?? undefined}>{item.description || "No description"}</Table.Cell>
      {#if config.id === "skills"}<Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground max-lg:hidden">{item.source ?? ""}</Table.Cell>{/if}
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render time(item)}</Table.Cell>
      <Table.Cell class="py-0">
        {#if canManage && !item.source}
          <!-- Who looks at a deleted document wants it back: that action waits for no pointer. -->
          <span class={cn("flex justify-end", !item.deletedAt && "row-actions")}>
            {#if item.deletedAt}<IconAction label={`Restore ${config.singular} ${item.name}`} size="sm" side="left" disabled={restore.isPending} onclick={() => restore.mutate(item)}><ArchiveRestore aria-hidden="true" /></IconAction>
            {:else}<IconAction label={`Delete ${config.singular} ${item.name}`} size="sm" side="left" onclick={() => ((deleteTarget = item), (deleteOpen = true))}><Trash2 aria-hidden="true" /></IconAction>{/if}
          </span>
        {/if}
      </Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(item)}
    <span class="flex flex-wrap items-baseline gap-x-3">
      <a href={href(item)} class="min-h-6 min-w-0 flex-1 basis-40 rounded-sm font-medium outline-hidden [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">{item.name}</a>
      <span class="shrink-0 text-body-sm text-muted-foreground">{@render time(item)}</span>
    </span>
    <p class="mt-0.5 truncate text-body-sm text-muted-foreground">{item.source ? `${item.source} · ` : ""}{item.description || "No description"}</p>
  {/snippet}
</DataTable>

<CreateDocumentSheet bind:open={createOpen} {config} stored={all} />
{#if config.id === "skills"}<SkillSourceSheet bind:open={importOpen} />{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${deleteTarget?.name ?? config.singular}?`}
  description={config.deleteNote}
  confirmLabel={`Delete ${config.singular}`}
  destructive
  busy={remove.isPending}
  error={remove.isError ? remove.error.message : null}
  onConfirm={() => { if (deleteTarget) remove.mutate(deleteTarget); }}
  onClose={() => remove.reset()}
/>
