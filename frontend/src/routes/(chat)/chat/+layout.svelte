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
  import FilePreview from "#lib/components/chat/FilePreview.svelte";
  import ConversationList from "#lib/components/chat/ConversationList.svelte";
  import MemorySheet from "#lib/components/chat/MemorySheet.svelte";
  import { chatUi } from "#lib/components/chat/state.svelte.ts";
  import DiscardQuestion from "#lib/components/layout/DiscardQuestion.svelte";

  let { children }: { children?: Snippet } = $props();
  const phone = new MediaQuery("max-width: 767px");
  const listOnly = $derived(phone.current && chatUi.list);
  // Below lg a document covers the page: nothing behind it takes the keyboard.
  const narrow = new MediaQuery("max-width: 1023px");
  const covered = $derived(narrow.current && !!chatUi.document);
  $effect(() => () => { chatUi.list = false; chatUi.memory = false; chatUi.files = false; chatUi.preview = null; chatUi.document = null; });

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
  <aside class={["sidebar-surface h-full min-h-0 shrink-0 flex-col md:flex md:w-72", listOnly ? "flex w-full" : "hidden"]} aria-label="Iris Chat" inert={covered}>
    <ConversationList />
  </aside>
  <main id="main-content" tabindex="-1" class={["min-w-0 flex-1 overflow-hidden bg-background focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:my-2 md:mr-2 md:rounded-xl md:shadow-panel", listOnly && "hidden"]}><!-- slop-ok: skip-link target (tabindex=-1), not a control -->
    {@render children?.()}
  </main>
</div>
<MemorySheet />
<FilePreview />
<DiscardQuestion />
