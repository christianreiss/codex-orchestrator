<script lang="ts">
  /** A file, shown as far as the server can show it: a picture, sheets, pages or text. Full screen on a phone. */
  import Download from "@lucide/svelte/icons/download";
  import { createQuery } from "@tanstack/svelte-query";
  import { SegmentedControl, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { chatApi, chatKeys, fileUrl, pageUrl } from "#lib/api/chat.ts";
  import { KIND_LABELS, languageOf } from "#lib/chat/files.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import CodeView from "./CodeView.svelte";
  import { chatUi } from "./state.svelte.ts";

  // Kept while the dialog fades out, so it does not empty under the reader.
  let shown = $state.raw(chatUi.preview);
  $effect(() => { if (chatUi.preview) { shown = chatUi.preview; sheet = "0"; } });
  const preview = createQuery(() => ({ queryKey: chatKeys.preview(shown?.id ?? ""), queryFn: () => chatApi.preview(shown!.id), enabled: !!shown, retry: false }));
  let sheet = $state("0");
  const table = $derived(preview.data?.type === "table" ? preview.data.sheets[Number(sheet)] ?? preview.data.sheets[0] : null);
</script>

<Dialog.Root bind:open={() => !!chatUi.preview, (open) => { if (!open) chatUi.preview = null; }}>
  <Dialog.Content size="wide" class="flex h-[min(52rem,calc(100dvh-2rem))] flex-col gap-3 overflow-hidden max-sm:left-0 max-sm:top-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:w-full max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none">
    {#if shown}
      <Dialog.Header class="shrink-0 pr-10">
        <Dialog.Title class="truncate">{shown.name}</Dialog.Title>
        <Dialog.Description>{KIND_LABELS[shown.kind]} · {formatBytes(shown.size_bytes)}</Dialog.Description>
      </Dialog.Header>
      <div class="flex min-h-0 flex-1 flex-col gap-2">
        {#if preview.isError}
          <StateBlock state="error" message="Could not load the preview" cause={preview.error} onRetry={() => void preview.refetch()} />
        {:else if !preview.data}
          <StateBlock state="loading" message="Loading the preview" rows={5} tail={false} />
        {:else if preview.data.type === "image"}
          <div class="grid min-h-0 flex-1 place-items-center overflow-auto"><img src={fileUrl(shown.id)} alt={shown.name} class="max-h-full max-w-full bg-white object-contain" /></div>
        {:else if preview.data.type === "text"}
          <CodeView text={preview.data.text} language={languageOf(shown.name)} label={`Content of ${shown.name}`} class="min-h-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" />
          {#if preview.data.truncated}<p class="text-body-sm text-muted-foreground">Only the beginning is shown. Download for all of it.</p>{/if}
        {:else if preview.data.type === "table" && table}
          {#if preview.data.sheets.length > 1}
            <SegmentedControl label="Sheet" value={sheet} options={preview.data.sheets.map((s, i) => ({ value: String(i), label: s.name }))} onChange={(next) => (sheet = next)} class="shrink-0" />
          {/if}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -- a box that scrolls must be reachable by keyboard -->
          <div class="min-h-0 flex-1 overflow-auto rounded-lg border outline-hidden focus-visible:ring-2 focus-visible:ring-ring" tabindex="0" role="region" aria-label={`Sheet ${table.name}`}>
            {#if table.rows.length}
              <table class="min-w-full border-collapse text-body-sm">
                <thead><tr>{#each table.rows[0] as cell, c (c)}<th class="sticky top-0 whitespace-nowrap border-b bg-muted px-3 py-1.5 text-left font-medium">{cell}</th>{/each}</tr></thead>
                <tbody>{#each table.rows.slice(1) as line, r (r)}<tr>{#each line as cell, c (c)}<td class="max-w-[24rem] truncate border-b px-3 py-1.5 tabular-nums" title={cell}>{cell}</td>{/each}</tr>{/each}</tbody>
              </table>
            {:else}<p class="p-3 text-body-sm text-muted-foreground">This sheet is empty.</p>{/if}
          </div>
          {#if table.more}<p class="text-body-sm text-muted-foreground">More rows are in the file.</p>{/if}
        {:else if preview.data.type === "pages"}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -- a box that scrolls must be reachable by keyboard -->
          <div class="min-h-0 flex-1 space-y-3 overflow-auto rounded-lg bg-muted p-3 outline-hidden focus-visible:ring-2 focus-visible:ring-ring" tabindex="0" role="region" aria-label="Pages">
            {#each { length: preview.data.count } as _, i (i)}
              <!-- The room of a page until it has arrived: only the pages near the reader are fetched. -->
              <img src={pageUrl(shown.id, i + 1)} alt={`Page ${i + 1} of ${preview.data.count}`} loading="lazy" class="mx-auto aspect-[210/297] w-full max-w-3xl bg-white" onload={(event) => (event.currentTarget as HTMLImageElement).classList.remove("aspect-[210/297]")} />
            {/each}
          </div>
        {:else}
          <p class="py-8 text-center text-body text-muted-foreground">There is no preview for this file.</p>
        {/if}
      </div>
      <div class="flex shrink-0 justify-end"><Button variant="outline" href={fileUrl(shown.id)} download={shown.name} class="pointer-coarse:min-h-11"><Download class="h-4 w-4" aria-hidden="true" />Download</Button></div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
