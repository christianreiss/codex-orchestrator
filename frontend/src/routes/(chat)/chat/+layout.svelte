<script lang="ts">
  /**
   * Iris Chat inside the console's frame (layout/AppShell.svelte): its list goes into the shared sidebar, a
   * conversation onto the panel. Below md one of the two fills the screen.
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
  import ChatSidebar from "#lib/components/chat/ChatSidebar.svelte";
  import MemorySheet from "#lib/components/chat/MemorySheet.svelte";
  import HandOver from "#lib/components/chat/HandOver.svelte";
  import VoiceSetup from "#lib/components/chat/VoiceSetup.svelte";
  import { stopVoice, voice } from "#lib/components/chat/voice.svelte.ts";
  import { onDestroy, untrack } from "svelte";
  import { page } from "$app/state";
  import { chatUi } from "#lib/components/chat/state.svelte.ts";
  import { shellLayout } from "#lib/components/layout/shell.svelte.ts";

  let { children }: { children?: Snippet } = $props();
  const phone = new MediaQuery("max-width: 767px");
  const listOnly = $derived(phone.current && chatUi.list);
  // Below lg a document covers the page: nothing behind it takes the keyboard.
  const narrow = new MediaQuery("max-width: 1023px");
  const covered = $derived(narrow.current && !!chatUi.document);
  $effect.pre(() => {
    shellLayout.side = { content: ChatSidebar, get full() { return listOnly; }, get covered() { return covered; }, close: () => (chatUi.list = false) };
    return () => (shellLayout.side = null);
  });
  $effect(() => () => { chatUi.list = chatUi.archived = false; chatUi.search = ""; chatUi.memory = false; chatUi.files = false; chatUi.voiceSetup = false; chatUi.handover = chatUi.reveal = null; chatUi.preview = null; chatUi.document = null; });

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

{@render children?.()}
<MemorySheet />
<VoiceSetup />
<HandOver />
<FilePreview />
