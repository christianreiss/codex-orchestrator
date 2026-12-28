<script lang="ts">
  /** Files the assistant made: a chart is shown as it is, every other file as a card; both open the preview. */
  import Download from "@lucide/svelte/icons/download";
  import { IconAction } from "#lib/components/page/index.ts";
  import { fileUrl, type FileRef } from "#lib/api/chat.ts";
  import { KIND_LABELS } from "#lib/chat/files.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import FileMark from "./FileMark.svelte";
  import { chatUi } from "./state.svelte.ts";

  let { files }: { files: FileRef[] } = $props();
  const open = "outline-hidden focus-visible:ring-2 focus-visible:ring-ring";
</script>

<ul class="my-3 flex flex-wrap items-start gap-2" aria-label="Files">
  {#each files as file (file.id)}
    {#if file.kind === "image"}
      <li class="w-full min-w-0">
        <button type="button" class={["block max-w-full overflow-hidden rounded-lg border", open]} aria-label={`Open ${file.name}`} onclick={() => (chatUi.preview = file)}>
          <img src={fileUrl(file.id)} alt={file.name} class="max-h-[28rem] min-h-24 max-w-full bg-white object-contain" />
        </button>
        <p class="flex items-center gap-2 text-caption text-muted-foreground"><span class="min-w-0 truncate">{file.name}</span><span class="shrink-0">{formatBytes(file.size_bytes)}</span><IconAction label={`Download ${file.name}`} size="sm" href={fileUrl(file.id)}><Download aria-hidden="true" /></IconAction></p>
      </li>
    {:else}
      <li class="flex w-full min-w-0 items-center gap-1 rounded-lg border pr-1.5 transition-colors hover:bg-muted sm:w-[calc(50%-0.25rem)]">
        <button type="button" class={["flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 text-left", open]} onclick={() => (chatUi.preview = file)}>
          <span class="text-muted-foreground"><FileMark kind={file.kind} /></span>
          <span class="min-w-0"><span class="block truncate text-body font-medium">{file.name}</span><span class="block text-caption text-muted-foreground">{KIND_LABELS[file.kind]} · {formatBytes(file.size_bytes)}</span></span>
        </button>
        <IconAction label={`Download ${file.name}`} size="sm" href={fileUrl(file.id)}><Download aria-hidden="true" /></IconAction>
      </li>
    {/if}
  {/each}
</ul>
