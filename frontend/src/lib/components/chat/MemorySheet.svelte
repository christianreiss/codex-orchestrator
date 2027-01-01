<script lang="ts">
  /** The chat's settings: memory, the user's own instructions, the default model, notifications and the import. */
  import Pencil from "@lucide/svelte/icons/pencil";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { IconAction, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { chatApi, chatKeys, type ChatSettings, type Memories, type Memory, type Selection } from "#lib/api/chat.ts";
  import { resolveSelection } from "#lib/chat/selection.ts";
  import ImportDialog from "./ImportDialog.svelte";
  import HistoryImportDialog from "./HistoryImportDialog.svelte";
  import ModelChip from "./ModelChip.svelte";
  import NotifySetting from "./NotifySetting.svelte";
  import RecapSetting from "./RecapSetting.svelte";
  import CreditSetting from "./CreditSetting.svelte";
  import VoiceSettings from "./VoiceSettings.svelte";
  import { chatUi } from "./state.svelte.ts";

  const qc = useQueryClient();
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: chatUi.memory, retry: false }));
  const settings = createQuery(() => ({ queryKey: chatKeys.settings, queryFn: chatApi.settings, enabled: chatUi.memory }));
  const memories = createQuery(() => ({ queryKey: chatKeys.memories, queryFn: chatApi.memories, enabled: chatUi.memory }));
  const words = (cause: unknown) => (cause instanceof Error ? cause.message : "the server refused");

  // Settings save the whole record; the switch and the model keep the stored instructions, never the draft.
  let saving = $state("");
  let failure = $state<{ at: string; text: string } | null>(null);
  async function save(at: string, change: Partial<ChatSettings>) {
    saving = at;
    failure = null;
    try {
      await chatApi.saveSettings({ ...settings.data!, ...change });
      await qc.invalidateQueries({ queryKey: chatKeys.settings });
      if (at === "instructions") instructions = null;
    } catch (cause) {
      failure = { at, text: `Not saved: ${words(cause)}` };
    }
    saving = "";
  }
  let instructions = $state<string | null>(null);
  const selection = $derived<Selection | null>(status.data ? resolveSelection(status.data, settings.data?.selection) : null);

  /** Every change answers with the whole list. */
  async function memory(at: string, run: () => Promise<Memories>) {
    failure = null;
    try { qc.setQueryData(chatKeys.memories, await run()); return true; }
    catch (cause) { failure = { at, text: `Not saved: ${words(cause)}` }; return false; }
  }
  let added = $state("");
  async function add(event: Event) {
    event.preventDefault();
    const text = added.trim();
    if (text && (await memory("add", () => chatApi.addMemory(text)))) added = "";
  }
  let editing = $state<{ id: string; text: string } | null>(null);
  async function edit(event: Event) {
    event.preventDefault();
    const change = editing!;
    if (change.text.trim() && (await memory(change.id, () => chatApi.editMemory(change.id, change.text.trim())))) editing = null;
  }
  let importing = $state(false);
  let history = $state(false);
  let deleting = $state<Memory | null>(null);
  let asking = $state(false);
</script>

<Sheet.Root bind:open={chatUi.memory}>
  <Sheet.Content class="w-full sm:max-w-lg" focusSelf tabindex={-1}>
    <Sheet.Header>
      <Sheet.Title>Chat settings</Sheet.Title>
      <Sheet.Description class="sr-only">Memory, notes from your other chats, instructions, default model, API credit, voice, notifications and import.</Sheet.Description>
    </Sheet.Header>
    {#if settings.isError || memories.isError}
      <StateBlock state="error" message="Could not load your settings" cause={settings.error ?? memories.error} onRetry={() => { void settings.refetch(); void memories.refetch(); }} />
    {:else if !settings.data || !memories.data}
      <StateBlock state="loading" message="Loading your settings" rows={4} tail={false} />
    {:else}
      <section class="mt-3 space-y-2" aria-labelledby="chat-memory-title">
        <div class="flex items-center justify-between gap-3">
          <h3 id="chat-memory-title" class="text-h2">What the chat knows about you</h3>
          <span class="flex items-center gap-2">
            {#if status.data}<Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={() => (importing = true)}>Import</Button>{/if}
            <Switch aria-label="Use memory" checked={settings.data.memory_enabled} disabled={saving === "memory"} onCheckedChange={(next) => void save("memory", { memory_enabled: Boolean(next) })} />
          </span>
        </div>
        {#if !settings.data.memory_enabled}<p class="text-body-sm text-muted-foreground">Memory is off: answers use neither these nor the notes from your other chats.</p>{/if}
        {#if failure?.at === "memory"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
        {#if memories.data.memories.length}
          <ul class="divide-y">
            {#each memories.data.memories as entry (entry.id)}
              <li class="py-1.5">
                {#if editing?.id === entry.id}
                  <form onsubmit={edit} class="space-y-2" novalidate>
                    <Textarea aria-label="Memory" bind:value={editing.text} rows={2} {@attach (node: HTMLElement) => node.focus()} />
                    <div class="flex justify-end gap-2"><Button type="button" variant="ghost" size="sm" onclick={() => (editing = null)}>Cancel</Button><Button type="submit" variant="outline" size="sm" disabled={!editing.text.trim()}>Save</Button></div>
                  </form>
                {:else}
                  <div class="flex items-start gap-2">
                    <p class="min-w-0 flex-1 py-1.5 text-body [overflow-wrap:anywhere]">{entry.text}</p>
                    <IconAction label="Edit memory" size="sm" onclick={() => (editing = { id: entry.id, text: entry.text })}><Pencil aria-hidden="true" /></IconAction>
                    <IconAction label="Delete memory" size="sm" onclick={() => { deleting = entry; asking = true; }}><Trash2 aria-hidden="true" /></IconAction>
                  </div>
                {/if}
                {#if failure?.at === entry.id}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
              </li>
            {/each}
          </ul>
        {:else}
          <p class="text-body-sm text-muted-foreground">Nothing yet.</p>
        {/if}
        <form onsubmit={add} class="flex gap-2" novalidate>
          <Input aria-label="Add something to remember" placeholder="Add something to remember" bind:value={added} />
          <Button type="submit" variant="outline" disabled={!added.trim()}>Add</Button>
        </form>
        {#if failure?.at === "add"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
      </section>

      <RecapSetting enabled={settings.data.recaps_enabled} memory={settings.data.memory_enabled} busy={saving === "recaps"} failure={failure?.at === "recaps" ? failure.text : ""} onswitch={(next) => void save("recaps", { recaps_enabled: next })} />

      <form class="mt-6 space-y-2" novalidate onsubmit={(event) => { event.preventDefault(); void save("instructions", { instructions: instructions! }); }}>
        <label class="block text-h2" for="chat-instructions">Your instructions</label>
        <Textarea id="chat-instructions" rows={5} class="[field-sizing:content] max-h-72" placeholder="How should answers be written?" value={instructions ?? settings.data.instructions} oninput={(event: Event) => (instructions = (event.currentTarget as HTMLTextAreaElement).value)} />
        <div class="flex items-center justify-end gap-3">
          {#if failure?.at === "instructions"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
          <Button type="submit" variant="outline" disabled={saving === "instructions" || instructions === null || instructions === settings.data.instructions}>Save changes</Button>
        </div>
      </form>

      {#if status.data?.engines.length}
        <section class="mt-6 space-y-1" aria-labelledby="chat-model-title">
          <h3 id="chat-model-title" class="text-h2">Default model</h3>
          <ModelChip engines={status.data.engines} {selection} label="Default model" side="top" onSelect={(next) => void save("model", { selection: next })} />
          {#if failure?.at === "model"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
        </section>
      {/if}

      <CreditSetting />

      {#if status.data}<VoiceSettings speech={status.data.voice} />{/if}

      <NotifySetting />

      <section class="mt-6 space-y-2" aria-labelledby="chat-history-title">
        <h3 id="chat-history-title" class="text-h2">Conversations from elsewhere</h3>
        <Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={() => (history = true)}>Import from claude.ai or ChatGPT</Button>
      </section>
    {/if}
  </Sheet.Content>
</Sheet.Root>

{#if status.data && settings.data && memories.data}
  <ImportDialog bind:open={importing} status={status.data} {selection} memoryOn={settings.data.memory_enabled} entries={memories.data.memories.length} />
{/if}

<HistoryImportDialog bind:open={history} />

<ConfirmDialog bind:open={asking} title="Delete this memory?" description={deleting ? `“${deleting.text}”` : ""} confirmLabel="Delete memory" destructive onConfirm={async () => { asking = false; await memory(deleting!.id, () => chatApi.deleteMemory(deleting!.id)); }} />
