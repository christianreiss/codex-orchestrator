<script lang="ts">
  /** The notes and files agents and operators keep for this project. A row opens to read; it is changed in the same sheet. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import FileText from "@lucide/svelte/icons/file-text";
  import StickyNote from "@lucide/svelte/icons/sticky-note";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { DataTable, IconAction, SegmentedControl, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import DocumentSheet from "#lib/components/projects/DocumentSheet.svelte";
  import ProjectAction from "#lib/components/projects/ProjectAction.svelte";
  import ProjectAddButton from "#lib/components/projects/ProjectAddButton.svelte";
  import { KIND_OPTIONS, documentRows, parseKind, type DocRow } from "#lib/components/projects/documents-model.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { deleteFile, deleteNote, fetchFiles, fetchNotes, projectKeys } from "#lib/api/projects.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const qc = useQueryClient();
  const slug = $derived(page.params.slug ?? "");
  const canWrite = $derived($authStore.can("projects.manage"));

  const filterState = new UrlFilters({ q: "", kind: "" });
  const kind = $derived(parseKind(filterState.values.kind));
  const search = $derived(filterState.values.q.trim());

  const notes = createQuery(() => ({ queryKey: projectKeys.notes(slug), queryFn: () => fetchNotes(slug), enabled: slug.length > 0 && kind !== "files" }));
  const files = createQuery(() => ({ queryKey: projectKeys.files(slug), queryFn: () => fetchFiles(slug), enabled: slug.length > 0 && kind !== "notes" }));
  const all = $derived(documentRows(notes.data?.notes ?? [], files.data?.files ?? [], kind, ""));
  const rows = $derived(documentRows(notes.data?.notes ?? [], files.data?.files ?? [], kind, search));
  const loading = $derived((notes.isLoading && kind !== "files") || (files.isLoading && kind !== "notes"));
  const failure = $derived((kind !== "files" ? notes.error : null) ?? (kind !== "notes" ? files.error : null));

  let sheetOpen = $state(false);
  let chosen = $state.raw<DocRow | "note" | "file" | null>(null);
  /** The open document as the list has it now, so a change an agent makes meanwhile shows. */
  const shown = $derived(chosen && typeof chosen === "object" ? (all.find((row) => row.key === (chosen as DocRow).key) ?? chosen) : chosen);
  function open(doc: DocRow | "note" | "file") { chosen = doc; sheetOpen = true; }

  let toDelete = $state.raw<DocRow | null>(null);
  let confirmOpen = $state(false);
  function askDelete(row: DocRow) { toDelete = row; confirmOpen = true; }
  const remove = createMutation(() => ({
    mutationFn: (row: DocRow): Promise<unknown> => (row.kind === "note" ? deleteNote(slug, row.id) : deleteFile(slug, row.id)),
    onSuccess: (_answer, row) => { toast.success(row.kind === "note" ? "Note deleted" : "File deleted"); confirmOpen = false; sheetOpen = false; },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: projectKeys.notes(slug) });
      void qc.invalidateQueries({ queryKey: projectKeys.files(slug) });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    },
  }));
</script>

{#if canWrite}<ProjectAction>
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}<ProjectAddButton {...props} label="New document" choices />{/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="w-40">
      <DropdownMenu.Item onclick={() => open("note")}><StickyNote aria-hidden="true" /> New note</DropdownMenu.Item>
      <DropdownMenu.Item onclick={() => open("file")}><FileText aria-hidden="true" /> New file</DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu.Root>
</ProjectAction>{/if}

{#if loading || all.length > 0 || filterState.active}
  <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search documents" count={search ? `${rows.length} of ${all.length}` : undefined}>
    {#snippet filters()}<SegmentedControl compact label="Document kind" value={kind} options={KIND_OPTIONS} onChange={(next) => (filterState.values.kind = next === "all" ? "" : next)} />{/snippet}
  </Toolbar>
{/if}

<!-- On a phone the table is as wide as the page, so a long name wraps and a long description is cut. -->
<div class="max-sm:[&_table]:block max-sm:[&_tbody]:block">
<DataTable
  items={rows}
  {loading}
  error={failure ? loadFailure(failure, "Could not load documents") : null}
  onRetry={() => { if (kind !== "files") void notes.refetch(); if (kind !== "notes") void files.refetch(); }}
  key={(row) => row.key}
  filtered={search !== ""}
  onClearFilters={() => (filterState.values.q = "")}
  emptyTitle={kind === "notes" ? "No notes yet" : kind === "files" ? "No files yet" : "No documents yet"}
  emptyDescription="Agents and operators keep plans, notes and files for this project here."
  caption="Project documents"
  reflow
>
  {#snippet head()}
    <Table.Head class="w-2/5">Name</Table.Head>
    <Table.Head>About</Table.Head>
    <Table.Head class="w-32">Changed</Table.Head>
    <Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>
  {/snippet}
  {#snippet row(item: DocRow)}
    <Table.Row class="relative cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("button")) open(item); }}>
      <Table.Cell class="max-w-0 max-sm:max-w-none max-sm:pb-0!">
        <span class="flex min-w-0 items-start gap-2.5">
          {#if item.kind === "note"}<StickyNote class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" role="img" aria-label="Note" />{:else}<FileText class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" role="img" aria-label="File" />{/if}
          <button type="button" class={cn("min-w-0 rounded-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring max-sm:[overflow-wrap:anywhere] max-sm:after:absolute max-sm:after:inset-0 sm:truncate", item.kind === "file" ? "font-mono text-body-sm font-medium" : "font-medium")} title={item.name} onclick={() => open(item)}>{item.name}</button>
        </span>
      </Table.Cell>
      <Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground max-sm:hidden!" title={item.summary || undefined}>{item.summary}</Table.Cell>
      <Table.Cell class="truncate whitespace-nowrap text-body-sm text-muted-foreground max-sm:pl-[2.375rem] max-sm:pt-0!"><Timestamp value={item.updatedAt} fallback="—" />{#if item.summary}<span class="sm:hidden">{` · ${item.summary}`}</span>{/if}</Table.Cell>
      <Table.Cell class="py-0 max-sm:hidden!">
        {#if canWrite}<span class="row-actions justify-end"><IconAction label="Delete {item.kind} {item.name}" size="sm" side="left" onclick={() => askDelete(item)}><Trash2 aria-hidden="true" /></IconAction></span>{/if}
      </Table.Cell>
    </Table.Row>
  {/snippet}
</DataTable>
</div>

<DocumentSheet {slug} bind:open={sheetOpen} doc={shown} {canWrite} onDelete={askDelete} />

<ConfirmDialog
  bind:open={confirmOpen}
  title={toDelete?.kind === "file" ? "Delete file?" : "Delete note?"}
  description={`${toDelete?.name ?? "This document"} is removed from the project for good.`}
  confirmLabel={toDelete?.kind === "file" ? "Delete file" : "Delete note"}
  destructive
  busy={remove.isPending}
  error={remove.isError ? remove.error.message : null}
  onClose={() => remove.reset()}
  onConfirm={() => { if (toDelete) remove.mutate(toDelete); }}
/>
