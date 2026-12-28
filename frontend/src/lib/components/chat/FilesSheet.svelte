<script lang="ts">
  /** Everything the conversation holds beside its words: documents and files. */
  import Download from "@lucide/svelte/icons/download";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { zipUrl, type DocumentRef, type FileRef } from "#lib/api/chat.ts";
  import { DOCUMENT_LABELS, KIND_LABELS } from "#lib/chat/files.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import FileMark from "./FileMark.svelte";
  import { chatUi } from "./state.svelte.ts";

  let { conversation, documents, files }: { conversation: string; documents: DocumentRef[]; files: Array<FileRef & { made: boolean }> } = $props();
  const row = "flex min-h-12 w-full min-w-0 items-center gap-3 rounded-md px-2 text-left outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
</script>

<Sheet.Root bind:open={chatUi.files}>
  <Sheet.Content class="w-full sm:max-w-md" focusSelf tabindex={-1}>
    <Sheet.Header>
      <Sheet.Title>Documents and files</Sheet.Title>
      <Sheet.Description class="sr-only">What this conversation holds.</Sheet.Description>
    </Sheet.Header>
    {#if documents.length}
      <section aria-labelledby="chat-documents-title">
        <h3 id="chat-documents-title" class="text-h2">Documents</h3>
        <ul class="-mx-2 mt-1">
          {#each documents as document (document.id)}
            <li><button type="button" class={row} onclick={() => { chatUi.files = false; chatUi.document = { conversation, id: document.id, version: null }; }}>
              <span class="min-w-0"><span class="block truncate text-body">{document.title}</span><span class="block text-caption text-muted-foreground">{DOCUMENT_LABELS[document.kind]} · version {document.version}</span></span>
            </button></li>
          {/each}
        </ul>
      </section>
    {/if}
    {#if files.length}
      <section aria-labelledby="chat-files-title" class="mt-4">
        <h3 id="chat-files-title" class="text-h2">Files</h3>
        <ul class="-mx-2 mt-1">
          {#each files as file (file.id)}
            <li><button type="button" class={row} onclick={() => { chatUi.files = false; chatUi.preview = file; }}>
              <span class="text-muted-foreground"><FileMark kind={file.kind} /></span>
              <span class="min-w-0"><span class="block truncate text-body">{file.name}</span><span class="block text-caption text-muted-foreground">{KIND_LABELS[file.kind]} · {formatBytes(file.size_bytes)} · {file.made ? "made here" : "from you"}</span></span>
            </button></li>
          {/each}
        </ul>
        {#if files.filter((f) => f.made).length > 1}
          <p class="mt-2"><a class="link inline-flex min-h-7 items-center gap-1.5 text-body-sm pointer-coarse:min-h-11" href={zipUrl(conversation)} download><Download class="h-4 w-4" aria-hidden="true" />Download all made here</a></p>
        {/if}
      </section>
    {/if}
  </Sheet.Content>
</Sheet.Root>
