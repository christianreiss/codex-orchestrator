<script lang="ts">
  /**
   * The frame of every signed-in page: the navigation on the canvas, the page on one raised panel that
   * scrolls by itself. No bar runs across the top; the page's own header (PageShell) names it. Below
   * md the panel fills the window and the tab bar carries the navigation.
   */
  import type { Snippet } from "svelte";
  import { page } from "$app/state";
  import { base } from "#lib/utils/base-path.ts";
  import { inSettings } from "#lib/nav.ts";
  import Chatty from "../chatty/Chatty.svelte";
  import { chattyDock } from "../chatty/dock.svelte";
  import DiscardQuestion from "./DiscardQuestion.svelte";
  import MobileNav from "./MobileNav.svelte";
  import SettingsNav from "./SettingsNav.svelte";
  import Sidebar from "./Sidebar.svelte";
  import { createAppearanceControl } from "./appearance.svelte";

  let { children }: { children?: Snippet } = $props();
  const appearance = createAppearanceControl();

  const path = $derived(page.url.pathname.replace(base, "") || "/");
  // The index lists the menu's entries itself, with a line each.
  const settingsMenu = $derived(inSettings(path) && !(path === "/settings" && !page.url.searchParams.get("group")));
  /** The panel's own height, for a column that stands still while the page beside it scrolls. */
  let panelHeight = $state(0);
  /** What the phone's bar covers at the foot of the page; it grows with the text and with a status line. */
  let barHeight = $state(0);
</script>

<!-- Behind Chatty's full-screen phone sheet the shell is inert; docked and
     floating Chatty are non-modal, so the page stays operable beside it. -->
<div class="contents" inert={chattyDock.modal}>
  <a class="skip-link" href="#main-content">Skip to content</a>
</div>

<div class="flex h-full min-h-0 w-full bg-canvas">
  <div class="contents" inert={chattyDock.modal}>
    <Sidebar {appearance} />
    <main
      id="main-content"
      tabindex="-1"
      bind:clientHeight={panelHeight}
      style:--panel-height="{panelHeight}px"
      style:--bar-height={barHeight ? `${barHeight}px` : undefined}
      class="app-main min-w-0 flex-1 overflow-y-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:my-2 md:mr-2 md:rounded-xl md:shadow-panel"><!-- slop-ok: skip-link target (tabindex=-1), not a control -->
      <!-- One place for the page, with or without the menu beside it: two would mount it anew and drop its drafts. -->
      <div class={settingsMenu ? "flex min-h-full items-stretch" : "contents"}>
        {#if settingsMenu}<SettingsNav />{/if}
        <div class={settingsMenu ? "min-w-0 flex-1" : "contents"}>{@render children?.()}</div>
      </div>
    </main>
    <MobileNav {appearance} bind:height={barHeight} />
  </div>
  <Chatty />
</div>
<DiscardQuestion />
