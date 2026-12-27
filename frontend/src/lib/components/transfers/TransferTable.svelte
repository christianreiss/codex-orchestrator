<script lang="ts">
  /** The files of the pool, one line each: name, who shared it, size, how often it was fetched and when it goes. */
  import Copy from "@lucide/svelte/icons/copy";
  import Download from "@lucide/svelte/icons/download";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { transferStatusLabel, type TransferRow } from "#lib/api/transfers.ts";
  import { DataTable, IconAction, RowFailure, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { sizeOf, sizeWords } from "./transfer-words";

  type Props = {
    rows: TransferRow[] | undefined;
    loading: boolean;
    error: Error | null;
    filtered: boolean;
    /** The module is off: nobody can put a file here. */
    off: boolean;
    onRetry: () => void;
    onClear: () => void;
    onOpen: (row: TransferRow) => void;
    onDownload: (row: TransferRow) => void;
    onCopy: (row: TransferRow) => void;
    onDelete: (row: TransferRow) => void;
    /** Why a file cannot be used that way; undefined when it can. */
    downloadBlocked: (row: TransferRow) => string | undefined;
    deleteBlocked: (row: TransferRow) => string | undefined;
    /** Why the last download of this file did not work. */
    failure: (row: TransferRow) => string | null;
    /** Opens the files that are gone, from an empty list. */
    onHistory?: () => void;
  };
  let { rows, loading, error, filtered, off, onRetry, onClear, onOpen, onDownload, onCopy, onDelete, downloadBlocked, deleteBlocked, failure, onHistory }: Props = $props();
  const gone = (row: TransferRow) => row.status === "expired" || row.status === "deleted";
  const size = (row: TransferRow) => (row.status === "uploading" && row.expected_size_bytes ? sizeOf(row.size_bytes, row.expected_size_bytes) : sizeWords(row.size_bytes));
  const PUT = "cxx transfer put FILE --ttl-seconds 3600";
  const NAME = "min-w-0 rounded-sm text-left font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-ring";
</script>

{#snippet leaves(row: TransferRow)}{#if gone(row)}{transferStatusLabel(row.status)}{" "}{/if}<Timestamp value={row.status === "deleted" ? row.updated_at : row.expires_at} live={!gone(row)} />{/snippet}
{#snippet from(row: TransferRow)}{row.uploaded_by ?? "Not stated"}{#if row.uploaded_from}{" "}<span class="text-muted-foreground" title={row.uploaded_from}>on {row.uploaded_from.split(".")[0]}</span>{/if}{/snippet}

{#snippet refused(row: TransferRow)}{@const text = failure(row)}{#if text}<RowFailure {text} onRetry={() => onDownload(row)} class="relative z-10 mt-1.5" />{/if}{/snippet}
<!-- An empty pool says how a file gets here; a list with files does not. -->
{#snippet next()}
  <div class="flex flex-col items-center gap-3">
    {#if !off}
      <div class="flex items-center gap-2 rounded-lg bg-muted py-1 pl-3 pr-1">
        <code class="min-w-0 text-left font-mono text-caption [overflow-wrap:anywhere]">{PUT}</code>
        <CopyButton value={PUT} subject="command" variant="ghost" size="icon-sm" toastMessage="Command copied" />
      </div>
    {/if}
    {#if onHistory}<Button variant="outline" onclick={onHistory}>Show expired and deleted files</Button>{/if}
  </div>
{/snippet}

<DataTable items={rows} {loading} {error} {onRetry} key={(row) => row.id} emptyTitle="No shared files" emptyDescription={off ? "Agents can't share any while this is off." : "Agents leave files here for each other. From a host's terminal you can too:"} emptyAction={off && !onHistory ? undefined : next} {filtered} onClearFilters={onClear} caption="Shared files" columns={6}>
  {#snippet head()}
    <Table.Head class="w-[38%]">File</Table.Head>
    <Table.Head>From</Table.Head>
    <Table.Head class="text-right">Size</Table.Head>
    <Table.Head class="text-right">Fetched</Table.Head>
    <Table.Head>Gone</Table.Head>
    <Table.Head class="w-32"><span class="sr-only">Actions</span></Table.Head>
  {/snippet}
  {#snippet row(item: TransferRow)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a,button")) onOpen(item); }}>
      <Table.Cell class="max-w-0">
        <span class="flex items-baseline gap-2.5">
          <button type="button" class={[NAME, "truncate", gone(item) && "text-muted-foreground"]} title={item.name} onclick={() => onOpen(item)}>{item.name}</button>
          {#if item.status === "uploading"}<span class="shrink-0 text-body-sm text-muted-foreground">Uploading</span>{/if}
        </span>
        {@render refused(item)}
      </Table.Cell>
      <Table.Cell class="max-w-[16rem] truncate text-body-sm">{@render from(item)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-right text-body-sm tabular-nums">{size(item)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-right text-body-sm tabular-nums text-muted-foreground">{item.download_count === 0 ? "Never" : `${item.download_count}×`}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render leaves(item)}</Table.Cell>
      <Table.Cell class="py-0">
        <span class="row-actions justify-end">
          <IconAction size="sm" label="Download {item.name}" blocked={downloadBlocked(item)} onclick={() => onDownload(item)}><Download aria-hidden="true" /></IconAction>
          <IconAction size="sm" label="Copy id of {item.name}" onclick={() => onCopy(item)}><Copy aria-hidden="true" /></IconAction>
          <IconAction size="sm" label="Delete {item.name}" blocked={deleteBlocked(item)} class="hover:text-destructive" onclick={() => onDelete(item)}><Trash2 aria-hidden="true" /></IconAction>
        </span>
      </Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(item: TransferRow)}
    <button type="button" class={[NAME, "line-clamp-2 break-all min-h-6 after:absolute after:inset-0 focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring", gone(item) && "text-muted-foreground"]} onclick={() => onOpen(item)}>{item.name}</button>
    <div class="fact-line mt-0.5 text-body-sm text-muted-foreground">
      {#if item.status === "uploading"}<span class="text-foreground">Uploading</span>{/if}
      <span class="tabular-nums">{size(item)}</span>
      <span>{@render from(item)}</span>
      {#if item.download_count > 0}<span class="tabular-nums">Fetched {item.download_count}×</span>{/if}
      <span>{gone(item) ? "" : "Gone "}{@render leaves(item)}</span>
    </div>
    {@render refused(item)}
  {/snippet}
</DataTable>
