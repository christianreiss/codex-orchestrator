<script lang="ts">
  /**
   * Iris Chat's own frame, in place of the console's: conversations at the left, one of them on the panel.
   * Below md one of the two fills the screen.
   */
  import "#lib/styles/chat.css";
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { mode } from "mode-watcher";
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { chatApi, chatKeys } from "#lib/api/chat.ts";
  import { browserZone } from "#lib/chat/timing.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import FilePreview from "#lib/components/chat/FilePreview.svelte";
  import ConversationList from "#lib/components/chat/ConversationList.svelte";
  import MemorySheet from "#lib/components/chat/MemorySheet.svelte";
  import HandOver from "#lib/components/chat/HandOver.svelte";
  import VoiceSetup from "#lib/components/chat/VoiceSetup.svelte";
  import { stopVoice, voice } from "#lib/components/chat/voice.svelte.ts";
  import { onDestroy, untrack } from "svelte";
  import { page } from "$app/state";
  import { chatUi } from "#lib/components/chat/state.svelte.ts";
  import DiscardQuestion from "#lib/components/layout/DiscardQuestion.svelte";

  let { children }: { children?: Snippet } = $props();
  const phone = new MediaQuery("max-width: 767px");
  const listOnly = $derived(phone.current && chatUi.list);
  // Below lg a document covers the page: nothing behind it takes the keyboard.
  const narrow = new MediaQuery("max-width: 1023px");
  const covered = $derived(narrow.current && !!chatUi.document);
  $effect(() => () => { chatUi.list = false; chatUi.memory = false; chatUi.files = false; chatUi.voiceSetup = false; chatUi.handover = chatUi.reveal = null; chatUi.preview = null; chatUi.document = null; });

  // Microphone and loudspeaker belong to the page they were started on.
  $effect(() => {
    const path = page.url.pathname;
    untrack(() => { if (voice.run && voice.run.path !== path) stopVoice(); });
  });
  onDestroy(stopVoice);

  // The server writes dates and runs tasks in the user's zone: told once a page load, when it differs.
  const qc = useQueryClient();
  const status = createQuery(() => ({ queryKey: chatKeys.status, queryFn: chatApi.status, enabled: $authStore.can("chat.use"), retry: false }));
  const settings = createQuery(() => ({ queryKey: chatKeys.settings, queryFn: chatApi.settings, enabled: !!status.data?.enabled }));
  let zoneTold = false;
  $effect(() => {
    const stored = settings.data;
    const zone = browserZone();
    if (!stored || zoneTold || !zone) return;
    zoneTold = true;
    if (stored.time_zone !== zone) void chatApi.saveSettings({ ...stored, time_zone: zone }).then(() => qc.invalidateQueries({ queryKey: chatKeys.settings })).catch(() => {});
  });

  // The installed app's window bar follows the theme that is shown.
  let themeColor = $state("");
  $effect(() => {
    void mode.current;
    const frame = requestAnimationFrame(() => (themeColor = getComputedStyle(document.body).backgroundColor));
    return () => cancelAnimationFrame(frame);
  });
</script>

<svelte:head>
  <link rel="manifest" href={`${resolve("/")}chat.webmanifest`} />
  <link rel="apple-touch-icon" href={`${resolve("/")}chat-icon-180.png`} />
  <meta name="application-name" content="Iris Chat" />
  <meta name="apple-mobile-web-app-title" content="Iris Chat" />
  {#if themeColor}<meta name="theme-color" content={themeColor} />{/if}
</svelte:head>

<a class="skip-link" href="#main-content">Skip to content</a>
<div class="flex h-full min-h-0 w-full bg-canvas">
  <!-- On a phone the list alone is the page: its landmark is then the main one. -->
  <svelte:element this={listOnly ? "main" : "aside"} id={listOnly ? "main-content" : undefined} tabindex={listOnly ? -1 : undefined} class={["sidebar-surface h-full min-h-0 shrink-0 flex-col md:flex md:w-72", listOnly ? "flex w-full" : "hidden"]} aria-label="Iris Chat" inert={covered}>
    <ConversationList heading={listOnly} />
  </svelte:element>
  <svelte:element this={listOnly ? "div" : "main"} id={listOnly ? undefined : "main-content"} tabindex={listOnly ? undefined : -1} class={["min-w-0 flex-1 overflow-hidden bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:my-2 md:mr-2 md:rounded-xl md:shadow-panel", listOnly && "hidden"]}><!-- slop-ok: skip-link target (tabindex=-1), not a control -->
    {@render children?.()}
  </svelte:element>
</div>
<MemorySheet />
<VoiceSetup />
<HandOver />
<FilePreview />
<DiscardQuestion />
