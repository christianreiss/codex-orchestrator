<script lang="ts">
  /** The first use of speaking: what it needs, the download and how far it is. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { chatApi, chatKeys, type ChatStatus } from "#lib/api/chat.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import { chatUi } from "./state.svelte.ts";

  const MODELS = [
    { name: "Parakeet TDT 0.6B v3", by: "NVIDIA", licence: "CC BY 4.0", url: "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3" },
    { name: "Supertonic 3", by: "Supertone", licence: "OpenRAIL-M", url: "https://huggingface.co/Supertone/supertonic-3" },
  ];
  const qc = useQueryClient();
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: chatUi.voiceSetup, retry: false }));
  const voice = $derived(status.data?.voice);
  // A download sends no events: while somebody watches its bar, the dialog asks again two seconds after each answer.
  $effect(() => {
    void status.dataUpdatedAt;
    void status.errorUpdatedAt;
    if (!chatUi.voiceSetup || voice?.state !== "downloading") return;
    const timer = setTimeout(() => void status.refetch(), 2000);
    return () => clearTimeout(timer);
  });
  let busy = $state(false);
  let problem = $state("");
  async function download() {
    busy = true;
    problem = "";
    try {
      const next = await chatApi.prepareVoice();
      qc.setQueryData<ChatStatus>(chatKeys.status, (old) => old && { ...old, voice: next });
    } catch (cause) {
      problem = `Not started: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
    busy = false;
  }
</script>

<Dialog.Root bind:open={chatUi.voiceSetup}>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>Set up speaking</Dialog.Title>
      <Dialog.Description>Speaking runs on your own server. It needs 1.1 GB of speech models once.</Dialog.Description>
    </Dialog.Header>
    <ul class="space-y-1 text-body-sm">
      {#each MODELS as model (model.name)}<li><a class="link" href={model.url} target="_blank" rel="noopener noreferrer">{model.name}</a>, {model.by}, {model.licence}</li>{/each}
      <li>Silero VAD, MIT</li>
    </ul>
    {#if voice?.state === "downloading"}
      <div class="space-y-1">
        <progress class="h-2 w-full" max={voice.bytes || 1} value={voice.done} aria-label="Download progress"></progress>
        <p class="text-body-sm text-muted-foreground">{formatBytes(voice.done)} of {formatBytes(voice.bytes)}. You can close this.</p>
      </div>
    {:else if voice?.state === "ready"}
      <p class="text-body" role="status">Speaking is ready.</p>
    {:else if voice?.state === "unreachable"}
      <p class="text-body-sm text-destructive" role="alert">The voice service does not answer.</p>
    {/if}
    {#if voice?.state === "missing" && voice.error}<p class="text-body-sm text-destructive" role="alert">{voice.error}</p>{/if}
    {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (chatUi.voiceSetup = false)}>Close</Button>
      {#if voice?.state === "missing"}<Button disabled={busy} onclick={download}>{voice.error ? "Try again" : "Download"}</Button>{/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
