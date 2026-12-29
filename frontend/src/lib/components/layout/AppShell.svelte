<script lang="ts">
  /**
   * The one frame of every signed-in page, in the console and in Iris Chat: the sidebar on the canvas, the page
   * on one raised panel. Both stay where they are when the operator switches between the two (ModeSwitch,
   * `Ctrl J`); only what they hold changes. A console page scrolls in the panel; a chat page fills it and scrolls
   * inside. No bar runs across the top; the page's own header (PageShell) names it. Below md the panel fills the
   * window: the console has its tab bar there, the chat one pane at a time.
   */
  import { untrack, type Snippet } from "svelte";
  import { beforeNavigate, goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { shownUrl } from "#lib/utils/url-filters.svelte.ts";
  import { inSettings } from "#lib/nav.ts";
  import Chatty from "../chatty/Chatty.svelte";
  import { chattyDock } from "../chatty/dock.svelte";
  import { useChatNav } from "./chat-nav.ts";
  import DiscardQuestion from "./DiscardQuestion.svelte";
  import MobileNav from "./MobileNav.svelte";
  import { modeOf, modePlaces } from "./mode-places.ts";
  import SettingsNav from "./SettingsNav.svelte";
  import { shellLayout } from "./shell.svelte";
  import Sidebar from "./Sidebar.svelte";

  let { children }: { children?: Snippet } = $props();

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  const chat = $derived(modeOf(path) === "chat");
  // The index lists the menu's entries itself.
  const settingsMenu = $derived(inSettings(path) && !(path === "/settings" && !page.url.searchParams.get("group")));
  /** On a phone the chat's list covers the conversation, which stays as it is behind it. */
  const listOnly = $derived(chat && !!shellLayout.side?.full);
  /** The panel's own height, for a column that stands still while the page beside it scrolls. */
  let panelHeight = $state(0);
  /** What the phone's bar covers at the foot of the page; it grows with the text and with a status line. */
  let barHeight = $state(0);

  // The switch leads back to where the operator was, with the filters the address shows.
  beforeNavigate(() => {
    const left = shownUrl();
    modePlaces.remember(left.pathname.replace(base, "") || "/", left.searchParams);
  });

  const chatNav = useChatNav();
  function switchByKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "j") return;
    if (!chat && !chatNav.visible) return;
    event.preventDefault();
    // A dialog waits for its answer first.
    if (event.repeat || document.querySelector(':is([role="dialog"], [role="alertdialog"])[data-state="open"]')) return;
    const open = chat ? "chat" : "console";
    // The place that is left is remembered by this navigation, so the way back is known the next time.
    void goto(resolve(modePlaces.target(chat ? "console" : "chat", open).slice(1)));
  }

  // The panel stands still and its new content comes up: a veil in the panel's own colour goes. Not on the first page.
  let switches = $state(0);
  let before = untrack(() => chat);
  $effect.pre(() => {
    if (chat === before) return;
    before = chat;
    untrack(() => (switches += 1));
  });
</script>

<svelte:window onkeydown={switchByKey} />

<!-- Behind Chatty's full-screen phone sheet the shell is inert; docked and
     floating Chatty are non-modal, so the page stays operable beside it. -->
<div class="contents" inert={!chat && chattyDock.modal}>
  <a class="skip-link" href="#main-content">Skip to content</a>
</div>

<div class="flex h-full min-h-0 w-full bg-canvas">
  <div class="contents" inert={!chat && chattyDock.modal}>
    <Sidebar />
    <div class={["relative min-w-0 flex-1 md:my-2 md:mr-2", listOnly ? "hidden" : "flex"]}>
      <main
        id={listOnly ? undefined : "main-content"}
        tabindex="-1"
        bind:clientHeight={panelHeight}
        style:--panel-height="{panelHeight}px"
        style:--bar-height={barHeight ? `${barHeight}px` : undefined}
        class={["min-w-0 flex-1 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:rounded-xl md:shadow-panel", chat ? "overflow-hidden bg-background" : "app-main overflow-y-auto"]}><!-- slop-ok: skip-link target (tabindex=-1), not a control -->
        <!-- One place for the page, with or without the menu beside it: two would mount it anew and drop its drafts. -->
        <div class={settingsMenu ? "flex min-h-full items-stretch" : "contents"}>
          {#if settingsMenu}<SettingsNav />{/if}
          <div class={settingsMenu ? "min-w-0 flex-1" : "contents"}>{@render children?.()}</div>
        </div>
      </main>
      {#key switches}{#if switches}<span class="mode-veil pointer-events-none absolute inset-0 z-40 bg-background md:rounded-xl" aria-hidden="true"></span>{/if}{/key}
    </div>
    {#if !chat}<MobileNav bind:height={barHeight} />{/if}
  </div>
  {#if !chat}<Chatty />{/if}
</div>
<DiscardQuestion />
