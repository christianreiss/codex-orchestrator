<script lang="ts">
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { toast } from "svelte-sonner";
  import Download from "@lucide/svelte/icons/download";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import Copy from "@lucide/svelte/icons/copy";
  import FileUp from "@lucide/svelte/icons/file-up";
  import { authStore } from "#lib/stores/auth.ts";
  import { DataTable, PageShell, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import TransferLimitsSection from "#lib/components/transfers/TransferLimitsSection.svelte";
  import TransferAuditSheet from "#lib/components/transfers/TransferAuditSheet.svelte";
  import RowActions, { type RowAction } from "#lib/components/data-table/RowActions.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import { deleteBlock, downloadBlock, ttlWords } from "#lib/components/transfers/ttl.ts";
  import { formatMib } from "#lib/utils/format.ts";
  import {
    transferDeleteMutation,
    transferDownloadMutation,
    transferListQuery,
    transferStateMutation,
    transferStateQuery,
    transferStatusLabel,
    type TransferRow,
  } from "#lib/api/transfers.ts";

  const stateQuery = transferStateQuery();
  // Held files by default; "All" adds expired and deleted ones, the trail the delete dialog promises.
  let scope = $state<"held" | "all">("held");
  const listQuery = transferListQuery(() => scope === "all");

  // `moduleState`, not `state`: a local of that name shadows the `$state` rune.
  const moduleState = $derived(stateQuery.data);
  const canManage = $derived($authStore.can("transfers.manage"));
  const canDownload = $derived($authStore.can("transfers.download"));

  const filterState = new UrlFilters({ q: "" });
  const search = $derived(filterState.values.q);
  let auditRow = $state<TransferRow | null>(null);
  let deleteTarget = $state<TransferRow | null>(null);

  const all = $derived(listQuery.data?.transfers);
  const rows = $derived(all?.filter((row) => [row.name, row.mime_type, row.uploaded_by].join(" ").toLowerCase().includes(search.trim().toLowerCase())));

  const stateMutation = transferStateMutation({
    onSuccess: (data) =>
      toast.success(data.enabled ? "Shared files enabled; hosts pick up the new instructions on their next launch" : "Shared files disabled; held files keep expiring on schedule"),
    onError: (err) => toast.error(err.message),
  });
  const downloadMutation = transferDownloadMutation({ onError: (err) => toast.error(err.message) });
  const deleteMutation = transferDeleteMutation({
    onSuccess: () => {
      toast.success("File deleted; its trail is kept");
      deleteTarget = null;
    },
    onError: (err) => toast.error(err.message),
  });

  async function copyId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      toast.success("File id copied");
    } catch {
      toast.error("Could not copy to the clipboard");
    }
  }

  function actionsFor(row: TransferRow): RowAction[] {
    const live = row.status === "live";
    return [
      {
        label: "Download",
        icon: Download,
        onClick: () => downloadMutation.mutate(row),
        disabled: !canDownload || !live,
        reason: !canDownload ? "Reading a file back needs the transfers.download capability" : downloadBlock(row.status),
      },
      { label: "Copy id", icon: Copy, onClick: () => void copyId(row.id) },
      {
        label: "Delete file",
        icon: Trash2,
        destructive: true,
        onClick: () => (deleteTarget = row),
        disabled: !canManage || !live,
        reason: canManage ? deleteBlock(row.status) : "Deleting a file needs the transfers.manage capability",
      },
    ];
  }

</script>

<PageShell
  title="Shared files"
  description="A fleet-wide pool of files agents hand each other. Every upload has a deadline; the bytes are swept off disk when it passes (file transfer)."
  toggle={{
    label: "Enable shared files",
    checked: moduleState?.enabled ?? false,
    disabled: !canManage || !moduleState || stateQuery.isError || stateQuery.isPending || stateMutation.isPending,
    onChange: (next) => stateMutation.mutate(next),
  }}
>
  {#if stateQuery.isError}<StateBlock state={stateQuery.data ? "stale" : "error"} cause={stateQuery.error} message={`Shared files state unavailable: ${stateQuery.error.message}.`} description={stateQuery.data ? "Previously loaded values may be stale." : undefined} onRetry={() => stateQuery.refetch()} retryLabel="Retry shared files state" />{/if}
  {#if stateMutation.isError}<p role="alert" class="text-body-sm text-destructive">{stateMutation.error.message}</p>{/if}
  <section aria-labelledby="held-files-heading" class="space-y-2">
    <h2 id="held-files-heading" class="sr-only">Held files</h2>
    <Toolbar bind:search={filterState.values.q} filtersActive={filterState.active} onClearFilters={() => filterState.clear()} searchPlaceholder="Search held files" count={rows && all ? (rows.length === all.length ? `${all.length} file${all.length === 1 ? "" : "s"}` : `${rows.length} of ${all.length}`) : undefined}>
      {#snippet filters()}
        <SegmentedControl
          label="Files shown"
          value={scope}
          options={[{ value: "held", label: "Held" }, { value: "all", label: "All", hint: "Includes expired and deleted files" }]}
          onChange={(value) => (scope = value === "all" ? "all" : "held")}
        />
      {/snippet}
    </Toolbar>
    <DataTable
      items={rows}
      loading={listQuery.isPending}
      error={listQuery.isError ? (listQuery.error ?? "Could not load files") : null}
      onRetry={() => listQuery.refetch()}
      key={(row) => row.id}
      emptyTitle="Nothing in the pool"
      emptyDescription={!moduleState || stateQuery.isError ? "No files are listed. The shared files module state is unavailable." : moduleState.enabled ? "No agent has uploaded a file yet. Uploads appear here until their TTL runs out." : "Shared files are switched off, so agents cannot upload anything."}
      emptyIcon={FileUp}
      filtered={search.trim() !== ""}
      onClearFilters={() => filterState.clear()}
      caption="Held files"
    >
      {#snippet head()}
        <Table.Head>Name</Table.Head>
        <Table.Head class="text-right">Size</Table.Head>
        <Table.Head>Uploaded by</Table.Head>
        <Table.Head class="text-right">Fetches</Table.Head>
        <Table.Head>Expires</Table.Head>
        <Table.Head class="w-10"><span class="sr-only">Actions</span></Table.Head>
      {/snippet}
      {#snippet row(item)}
        <Table.Row class="cursor-pointer" onclick={() => (auditRow = item)}>
          <Table.Cell class="max-w-[22rem]">
            <button type="button" class="block max-w-full truncate text-left font-medium underline-offset-4 hover:underline" onclick={(event) => { event.stopPropagation(); auditRow = item; }}>{item.name}</button>
            <span class="block truncate text-caption text-muted-foreground">{item.mime_type ?? "unknown type"}{item.status !== "live" ? ` · ${transferStatusLabel(item.status)}` : ""}</span>
          </Table.Cell>
          <Table.Cell class="whitespace-nowrap text-right">
            {formatMib(item.size_bytes)}
            {#if item.status === "uploading" && item.expected_size_bytes != null}<span class="text-muted-foreground">/ {formatMib(item.expected_size_bytes)}</span>{/if}
          </Table.Cell>
          <Table.Cell class="max-w-[12rem] truncate">{item.uploaded_by ?? "—"}</Table.Cell>
          <Table.Cell class="text-right">{item.download_count}</Table.Cell>
          <Table.Cell>
            <Timestamp value={item.expires_at} />
            {#if item.ttl_clamped}<span class="block text-caption text-muted-foreground">shortened from {ttlWords(item.requested_ttl_seconds)}</span>{/if}
          </Table.Cell>
          <Table.Cell onclick={(event: MouseEvent) => event.stopPropagation()}>
            <RowActions actions={actionsFor(item)} label={`Actions for ${item.name}`} />
          </Table.Cell>
        </Table.Row>
      {/snippet}
    </DataTable>
  </section>

  <TransferLimitsSection {moduleState} {canManage} loadError={stateQuery.isError ? stateQuery.error : null} onRetry={() => void stateQuery.refetch()} />

  <details class="text-body-sm text-muted-foreground">
    <summary class="cursor-pointer select-none font-medium text-foreground">How shared files work</summary>
    <p class="mt-2">
      Enabling adds a File Transfer section to every active host's AGENTS.md / CLAUDE.md, replacing the whole file on their next wrapper launch. Disabling stops the wrapper commands and <code>transfer_*</code> tools from serving; held files are retained and still expire on their own deadlines.
    </p>
    <p class="mt-2">
      The pool has no addressing: any agent that knows an id can fetch that file, and nothing tells a peer an upload happened. That is why every fetch is recorded: open a row to see who took a copy. The uploader shown on each row is asserted by the calling agent, not verified by the fleet.
    </p>
  </details>
</PageShell>

{#key auditRow?.id}
  <TransferAuditSheet row={auditRow} onOpenChange={(open) => { if (!open) auditRow = null; }} />
{/key}

<ConfirmDialog
  open={deleteTarget !== null}
  onClose={() => (deleteTarget = null)}
  title="Delete this file?"
  description={deleteTarget ? `The bytes of "${deleteTarget.name}" go immediately, before its deadline. Its record and fetch history are kept. Any agent still waiting on the id will get a not-found.` : ""}
  confirmLabel="Delete file"
  destructive
  busy={deleteMutation.isPending}
  error={deleteMutation.error?.message}
  onConfirm={() => { if (deleteTarget) deleteMutation.mutate(deleteTarget.id); }}
/>
