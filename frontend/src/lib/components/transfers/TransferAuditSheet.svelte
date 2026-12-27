<script lang="ts">
  /**
   * One shared file in a side sheet: where it came from, how long it stays, and who took a copy. Anybody
   * who knows a file's id can fetch it and nobody is told, so this history is the only account of that.
   */
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { formatDuration, transferActionLabel, transferEventsQuery, transferStatusLabel, type TransferRow } from "#lib/api/transfers.ts";
  import { Fact, Facts, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { keptSeconds, sizeOf, sizeWords } from "./transfer-words";

  type Props = {
    open: boolean;
    row: TransferRow | null;
    onClose: () => void;
    /** Undefined when the file cannot be used that way now; the list says why. */
    onDownload?: () => void;
    onDelete?: () => void;
    busy?: boolean;
    /** Why the last download did not work. */
    failure?: string | null;
  };
  let { open, row, onClose, onDownload, onDelete, busy = false, failure = null }: Props = $props();

  const query = transferEventsQuery(() => row?.id ?? null, () => open);
  const events = $derived(query.data?.events ?? []);
  const kept = $derived(row && keptSeconds(row));
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-xl">
    {#if row}
      <Sheet.Header>
        <Sheet.Title class="break-all">{row.name}</Sheet.Title>
        <Sheet.Description>
          {#if row.status === "uploading"}Uploading{row.expected_size_bytes ? `, ${sizeOf(row.size_bytes, row.expected_size_bytes)}` : ""}
          {:else if row.status === "live"}{sizeWords(row.size_bytes)} · gone <Timestamp value={row.expires_at} live />
          {:else}{transferStatusLabel(row.status)} <Timestamp value={row.status === "deleted" ? row.updated_at : row.expires_at} />{/if}
        </Sheet.Description>
      </Sheet.Header>

      <Facts>
        {#if row.description}<Fact label="About" value={row.description} />{/if}
        <!-- The name comes from the uploading agent; the fleet does not check it. -->
        <Fact label="From, as stated">{row.uploaded_by ?? "Not stated"}{#if row.uploaded_from}{" "}<span class="text-muted-foreground">on {row.uploaded_from}</span>{/if}</Fact>
        <Fact label="Kept for">{kept ? formatDuration(kept) : "Unknown"}{#if row.ttl_clamped && row.requested_ttl_seconds}<span class="text-muted-foreground">, asked for {formatDuration(row.requested_ttl_seconds)}</span>{/if}</Fact>
        {#if row.mime_type}<Fact label="Type" mono value={row.mime_type} />{/if}
        {#if row.content_sha256}<Fact label="SHA-256" mono><span class="break-all">{row.content_sha256}</span></Fact>{/if}
        <Fact label="File id"><span class="flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{row.id}</span><CopyButton value={row.id} variant="ghost" size="icon-sm" class="-my-1.5 shrink-0" aria-label="Copy file id" toastMessage="File id copied" /></span></Fact>
      </Facts>

      <section class="space-y-2" aria-labelledby="transfer-history">
        <h3 id="transfer-history" class="text-h3">History</h3>
        {#if query.isPending}
          <StateBlock state="loading" rows={2} message="Loading history" />
        {:else if query.isError}
          <StateBlock state="error" cause={query.error} message={`Could not load the history: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry audit trail" />
        {:else}
          <ol class="divide-y text-body">
            {#each events as event (event.id)}
              <li class="flex items-baseline justify-between gap-4 py-2">
                <span class="min-w-0 [overflow-wrap:anywhere]">{transferActionLabel(event)}{#if event.detail}<span class="text-body-sm text-muted-foreground">{" · "}{event.detail}</span>{/if}</span>
                <span class="shrink-0 text-body-sm text-muted-foreground"><Timestamp value={event.created_at} /></span>
              </li>
            {:else}<li class="py-2 text-muted-foreground">Nothing recorded yet.</li>{/each}
          </ol>
        {/if}
      </section>

      {#if onDownload || onDelete}
        <Sheet.Footer>
          {#if failure}<p role="alert" class="basis-full text-body-sm text-destructive [overflow-wrap:anywhere]">{failure}</p>{/if}
          {#if onDelete}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" onclick={onDelete}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete</Button>{/if}
          {#if onDownload}<Button disabled={busy} onclick={onDownload}>Download</Button>{/if}
        </Sheet.Footer>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>
