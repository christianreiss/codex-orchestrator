<script lang="ts">
  /** The files of a message: a picture shows itself and opens large, sound and film play here, anything else is a row that downloads. */
  import { createQuery } from '@tanstack/svelte-query';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import FileIcon from '@lucide/svelte/icons/file';
  import { api } from '#lib/api/client.ts';
  import { MoreOptions } from '#lib/components/page/index.ts';
  import * as Dialog from '#lib/components/ui/dialog/index.ts';
  import { attachmentBase, attachmentUrl, type ChatFile } from '#lib/portal/chat-files.ts';
  import { formatBytes } from '#lib/utils/format.ts';
  let { session, ids }: { session: string; ids: string[] } = $props();
  let viewerOpen = $state(false);
  let viewed = $state<ChatFile | null>(null);
  const query = createQuery(() => ({
    queryKey: ['chat-attachments', session, ...ids],
    enabled: ids.length > 0,
    queryFn: ({ signal }: { signal: AbortSignal }) => Promise.all(ids.map(id => api.get<ChatFile>(`${attachmentBase(session)}/${id}`, { signal }))),
  }));
  const files = $derived(query.data ?? []);
  const isImage = (file: ChatFile) => /^image\/(png|jpeg|gif|webp)$/.test(file.mime_type);
  const inline = (file: ChatFile, variant?: string) => attachmentUrl(session, file.id, variant, true);
</script>

{#snippet row(file: ChatFile)}
  <a class="group/file flex w-fit max-w-full items-center gap-2 rounded-lg bg-foreground/[0.045] py-1.5 pl-2.5 pr-3 text-body-sm outline-hidden transition-colors hover:bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-ring dark:bg-foreground/[0.07]" href={attachmentUrl(session, file.id)} title="Download {file.name}">
    <FileIcon class="h-4 w-4 shrink-0 text-muted-foreground group-hover/file:hidden" aria-hidden="true" /><DownloadIcon class="hidden h-4 w-4 shrink-0 text-muted-foreground group-hover/file:block" aria-hidden="true" />
    <span class="min-w-0 truncate font-medium">{file.name}</span><span class="shrink-0 tabular-nums text-muted-foreground">{formatBytes(file.size_bytes)}</span>
  </a>
{/snippet}

<div class="mt-2 grid gap-2">
  {#if query.isError}<p class="text-body-sm text-destructive">Could not load the files: {query.error.message} <button type="button" class="link" onclick={() => void query.refetch()}>Retry</button></p>{/if}
  {#each files as file (file.id)}
    <div class="grid gap-1.5">
      {#if isImage(file)}
        <button type="button" class="w-fit overflow-hidden rounded-xl outline-hidden focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Open ${file.name}`} title="{file.name} · {formatBytes(file.size_bytes)}" onclick={() => { viewed = file; viewerOpen = true; }}><img src={inline(file)} alt={file.name} loading="lazy" class="max-h-72 max-w-full" /></button>
      {:else}
        {#if file.mime_type.startsWith('audio/')}<audio controls preload="none" src={inline(file)} class="max-w-full"></audio>
        {:else if file.mime_type.startsWith('video/')}<video controls preload="metadata" src={inline(file)} class="max-h-72 max-w-full rounded-xl"><track kind="captions" /></video>{/if}
        {@render row(file)}
      {/if}
      {#if file.processing}
        {#if file.processing.state === 'ready'}
          {#if file.processing.transcript}<p class="text-body-sm text-muted-foreground"><a href={attachmentUrl(session, file.id, 'transcript.json')} class="link">Download transcript</a></p>{/if}
          {#if file.processing.frames?.length}
            <MoreOptions label="Video frames" summary={String(file.processing.frames.length)}>
              <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">{#each file.processing.frames as frame (frame.variant)}<a class="overflow-hidden rounded-md outline-hidden focus-visible:ring-2 focus-visible:ring-ring" href={attachmentUrl(session, file.id, frame.variant)}><img src={inline(file, frame.variant)} alt={`Frame at ${frame.timestamp.toFixed(1)}s`} loading="lazy" /></a>{/each}</div>
            </MoreOptions>
          {/if}
        {:else}<p class="text-body-sm {file.processing.error ? 'text-destructive' : 'text-muted-foreground'}">{file.processing.error || 'The agent gets this file once it is prepared.'}</p>{/if}
      {/if}
    </div>
  {/each}
</div>

<Dialog.Root bind:open={viewerOpen}>
  <Dialog.Content size="wide">
    {#if viewed}
      <Dialog.Header><Dialog.Title class="break-all">{viewed.name}</Dialog.Title></Dialog.Header>
      <img src={inline(viewed)} alt={viewed.name} class="mx-auto max-h-[75dvh] max-w-full rounded-lg" />
      <div>{@render row(viewed)}</div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
