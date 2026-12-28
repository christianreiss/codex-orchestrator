<script lang="ts">
  /** The place in an answer where a document was written or changed; a click opens it beside the conversation. */
  import PanelRight from "@lucide/svelte/icons/panel-right";
  import type { DocumentRef } from "#lib/api/chat.ts";
  import { DOCUMENT_LABELS } from "#lib/chat/files.ts";
  import { chatUi } from "./state.svelte.ts";

  let { conversation, document: ref }: { conversation: string; document: DocumentRef } = $props();
  const open = $derived(chatUi.document?.id === ref.id);
</script>

<button type="button" class={["my-3 flex min-h-14 w-full max-w-md items-center gap-3 rounded-xl border px-4 py-2 text-left outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring", open && "bg-muted"]}
  aria-expanded={open} onclick={(event) => { chatUi.opener = event.currentTarget; chatUi.document = { conversation, id: ref.id, version: ref.version }; }}>
  <span class="min-w-0 flex-1"><span class="block truncate text-body font-semibold">{ref.title}</span><span class="block text-caption text-muted-foreground">{DOCUMENT_LABELS[ref.kind]} · version {ref.version}</span></span>
  <PanelRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
</button>
