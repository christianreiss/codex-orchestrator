<script lang="ts">
  /** What another assistant knows: ask it with the text above, paste its answer, and the chat sorts it into its memory. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { chatApi, chatKeys, type ChatStatus, type Selection } from "#lib/api/chat.ts";
  import { EXPORT_PROMPT, MEMORY_LIMIT, MEMORY_NEARLY_FULL, importMessage, importRoom } from "#lib/chat/import.ts";
  import { reasonText } from "./text.ts";
  import { chatUi } from "./state.svelte.ts";

  type Props = { open: boolean; status: ChatStatus; selection: Selection | null; memoryOn: boolean; entries: number };
  let { open = $bindable(), status, selection, memoryOn, entries }: Props = $props();
  const qc = useQueryClient();
  let notes = $state("");
  let busy = $state(false);
  let problem = $state("");
  const room = $derived(importRoom(status.limits.text_chars));
  /** A send that may or may not have arrived is repeated under the same ids. */
  let pending: { notes: string; conversation: string; message: string } | null = null;

  async function submit(event: Event) {
    event.preventDefault();
    if (busy) return;
    problem = !notes.trim() ? "Paste the answer first." : notes.trim().length > room ? `Too long: up to ${room.toLocaleString("en")} characters.` : !status.available || !selection ? reasonText(status.reason) : "";
    if (problem) return;
    if (pending?.notes !== notes) pending = { notes, conversation: crypto.randomUUID(), message: crypto.randomUUID() };
    const { conversation, message } = pending;
    busy = true;
    try {
      await chatApi.create(conversation, selection!);
      await chatApi.send(conversation, { client_message_id: message, parent_id: null, text: importMessage(notes), files: [], selection: selection!, web_search: false });
      pending = null;
      notes = "";
      open = false;
      chatUi.memory = false;
      chatUi.list = false;
      await qc.invalidateQueries({ queryKey: chatKeys.all });
      await goto(resolve(`chat/${conversation}`));
    } catch (cause) {
      problem = `Not imported: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    busy = false;
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>Import from another assistant</Dialog.Title>
      <Dialog.Description>{memoryOn ? "The chat saves what still holds and tells you what it left out." : "Memory is off. Turn it on to import."}</Dialog.Description>
    </Dialog.Header>
    {#if memoryOn}
      <form onsubmit={submit} class="space-y-4" novalidate>
        {#if entries >= MEMORY_NEARLY_FULL}<p class="rounded-lg bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground">Memory holds {entries} of {MEMORY_LIMIT} entries, so not all of it may fit.</p>{/if}
        <div class="space-y-1.5">
          <p class="text-body font-medium">1. Give the other assistant this</p>
          <p class="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-body-sm">{EXPORT_PROMPT}</p>
          <CopyButton value={EXPORT_PROMPT} label="Copy text" copiedLabel="Copied" size="sm" />
        </div>
        <div class="space-y-1.5">
          <label class="block text-body font-medium" for="chat-import">2. Paste its answer</label>
          <Textarea id="chat-import" rows={7} class="max-h-[30dvh]" bind:value={notes} disabled={busy} aria-invalid={!!problem} aria-describedby={problem ? "chat-import-problem" : undefined} />
          {#if problem}<p id="chat-import-problem" class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
        </div>
        <Dialog.Footer>
          <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
          <Button type="submit" disabled={busy}>Import</Button>
        </Dialog.Footer>
      </form>
    {:else}
      <Dialog.Footer><Button variant="outline" onclick={() => (open = false)}>Close</Button></Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>
