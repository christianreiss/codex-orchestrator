<script lang="ts">
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  /**
   * The audit trail for one transfer.
   *
   * This is the page's reason for existing as much as the table is. The pool has
   * no addressing — any agent that knows an id can fetch a file, and nobody is
   * notified of an upload — so the only account anyone can give of who has a
   * copy is this list.
   */
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { grantedTtlSeconds, ttlWords } from "./ttl";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { formatMib } from "#lib/utils/format.ts";
  import {
    transferActionLabel,
    transferEventsQuery,
    type TransferRow,
  } from "#lib/api/transfers.ts";

  type Props = { row: TransferRow | null; onOpenChange: (open: boolean) => void };
  let { row, onOpenChange }: Props = $props();

  const query = transferEventsQuery(() => row?.id ?? null);
  const events = $derived(query.data?.events ?? []);
</script>

<Sheet.Root open={row !== null} {onOpenChange}>
  <Sheet.Content side="right" class="w-full sm:max-w-lg">
    {#if row}
      <Sheet.Header>
        <Sheet.Title class="break-all">{row.name}</Sheet.Title>
        <Sheet.Description>
          {formatMib(row.size_bytes)}
          {#if row.mime_type}· {row.mime_type}{/if}
          · expires <Timestamp value={row.expires_at} />
        </Sheet.Description>
      </Sheet.Header>

      <div class="mt-4 space-y-4">
        <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-caption">
          <dt class="text-muted-foreground">Id</dt>
          <dd class="flex items-center gap-1 font-mono"><span class="min-w-0 break-all">{row.id}</span><CopyButton value={row.id} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label="Copy file ID" toastMessage="File ID copied" /></dd>

          <dt class="text-muted-foreground">Uploaded by</dt>
          <dd>
            {row.uploaded_by ?? "not stated"}
            <span class="text-muted-foreground">(asserted by the caller)</span>
          </dd>

          {#if row.uploaded_from}
            <dt class="text-muted-foreground">From</dt>
            <dd class="break-all font-mono">{row.uploaded_from}</dd>
          {/if}

          {#if row.content_sha256}
            <dt class="text-muted-foreground">sha256</dt>
            <dd class="break-all font-mono">{row.content_sha256}</dd>
          {/if}

          <dt class="text-muted-foreground">Deadline</dt>
          <dd>
            {#if row.ttl_clamped}Asked for {ttlWords(row.requested_ttl_seconds)} · granted {ttlWords(grantedTtlSeconds(row))}{:else}{ttlWords(row.requested_ttl_seconds ?? grantedTtlSeconds(row))}{/if}
          </dd>

          {#if row.description}
            <dt class="text-muted-foreground">Description</dt>
            <dd>{row.description}</dd>
          {/if}
        </dl>

        <div>
          <h3 class="section-label mb-2">
            Trail
          </h3>
          {#if query.isPending}
            <div class="space-y-2">
              <Skeleton class="h-8 w-full" />
              <Skeleton class="h-8 w-full" />
            </div>
          {:else if query.isError}
            <StateBlock state="error" cause={query.error} message={`Could not load the audit trail: ${query.error.message}`} onRetry={() => query.refetch()} retryLabel="Retry audit trail" />
          {:else if events.length === 0}
            <p class="text-caption text-muted-foreground">Nothing recorded yet.</p>
          {:else}
            <ol class="space-y-2">
              {#each events as event (event.id)}
                <li class="flex items-baseline justify-between gap-3 border-b border-border pb-2 text-caption">
                  <span>
                    {transferActionLabel(event)}
                    {#if event.detail}
                      <span class="text-muted-foreground">— {event.detail}</span>
                    {/if}
                  </span>
                  <span class="shrink-0 text-muted-foreground"><Timestamp value={event.created_at} /></span>
                </li>
              {/each}
            </ol>
          {/if}
        </div>
      </div>
    {/if}
  </Sheet.Content>
</Sheet.Root>
