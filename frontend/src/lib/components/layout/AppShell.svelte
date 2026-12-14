<script lang="ts">
  import type { Snippet } from "svelte";
  import Chatty from "../chatty/Chatty.svelte";
  import { chattyDock } from "../chatty/dock.svelte";
  import Sidebar from "./Sidebar.svelte";
  import MobileNav from "./MobileNav.svelte";
  import TopBar from "./TopBar.svelte";
  import { createAppearanceControl } from "./appearance.svelte";

  let { children }: { children?: Snippet } = $props();
  // The account menu switches the theme; the top bar reports a failed save.
  const appearance = createAppearanceControl();
</script>

<!-- Behind Chatty's full-screen phone sheet the shell is inert; docked and
     floating Chatty are non-modal, so the page stays operable beside it. -->
<div class="contents" inert={chattyDock.modal}>
  <a class="skip-link" href="#main-content">Skip to content</a>
</div>

<div class="flex h-full min-h-0 w-full bg-background">
  <div class="contents" inert={chattyDock.modal}>
    <Sidebar {appearance} />
    <div class="flex min-w-0 flex-1 flex-col">
      <TopBar {appearance} />
      <main
        id="main-content"
        tabindex="-1"
        class="app-main min-h-0 flex-1 overflow-y-auto px-[min(1rem,5vw)] pt-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:px-6 md:pt-5"><!-- slop-ok: skip-link target (tabindex=-1), not a control -->
        <div class="mx-auto w-full max-w-[1600px]">
          {@render children?.()}
        </div>
      </main>
    </div>
    <MobileNav />
  </div>
  <Chatty />
</div>
