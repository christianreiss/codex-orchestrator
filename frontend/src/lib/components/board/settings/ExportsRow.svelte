<script lang="ts">
  /** Copies of the whole board to download; the server keeps each for seven days. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import Download from "@lucide/svelte/icons/download";
  import { SettingsRow, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { boardKeys, fetchExports } from "#lib/api/board.ts";
  import { base } from "#lib/utils/base-path.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import { BoardSave } from "./board-save.svelte.ts";

  let { slug }: { slug: string } = $props();
  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: boardKeys.exports(slug), queryFn: () => fetchExports(slug) }));
  const rows = $derived(query.data?.exports ?? []);
  const save = new BoardSave();
  async function create() {
    if ((await save.run("board_export_create", { slug })) !== null) void qc.invalidateQueries({ queryKey: boardKeys.exports(slug) });
  }
</script>

<SettingsRow label="Exports" value={query.data ? (rows.length ? String(rows.length) : "None") : undefined}>
  {#snippet info()}<p>An export holds every card with its comments, questions and evidence. It is kept for seven days.</p>{/snippet}
  {#if query.isError}<StateBlock state={query.data ? "stale" : "error"} cause={query.error} message={`Could not load the exports: ${query.error.message}`} onRetry={() => void query.refetch()} />
  {:else if query.isPending}<StateBlock state="loading" message="Loading the exports" rows={1} />{/if}
  {#if rows.length}
    <ul class="divide-y" aria-label="Exports">
      {#each rows as row (row.id)}
        <li class="flex items-center gap-1 py-1" data-row>
          <p class="min-w-0 flex-1 text-body"><Timestamp value={row.created_at} /> <span class="text-body-sm text-muted-foreground">· {formatBytes(row.size_bytes)} · kept until <Timestamp value={row.expires_at} absolute /></span></p>
          <CopyButton value={row.sha256} variant="ghost" size="icon" class="h-8 w-8 text-muted-foreground" aria-label="Copy SHA-256" title={`SHA-256 ${row.sha256}`} toastMessage="SHA-256 copied" />
          <a class="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" href={`${base}${row.download}`} download aria-label="Download export" title="Download"><Download class="h-4 w-4" aria-hidden="true" /></a>
        </li>
      {/each}
    </ul>
  {/if}
  <Button size="sm" variant="outline" disabled={save.busy} onclick={() => void create()}>{save.busy ? "Creating…" : "Create export"}</Button>
  {#if save.error}<p role="alert" class="text-body-sm text-destructive">{save.error}</p>{/if}
</SettingsRow>
