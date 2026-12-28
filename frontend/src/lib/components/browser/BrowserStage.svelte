<script lang="ts">
  /**
   * The browser's screen with all the room it is given: on the page, over the whole monitor, or in a
   * window of its own (`own`). Away from the page's header it brings a bar with the same controls.
   */
  import type { Snippet } from "svelte";
  import Maximize from "@lucide/svelte/icons/maximize";
  import Minimize from "@lucide/svelte/icons/minimize";
  import type { BrowserTask } from "#lib/api/browser.ts";
  import { IconAction, StateBlock } from "#lib/components/page/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import BrowserControls from "./BrowserControls.svelte";
  import type { BrowserDesk } from "./browser-desk.svelte.ts";
  import BrowserScreen from "./BrowserScreen.svelte";
  import { taskOwner } from "./browser-words";

  type Props = {
    desk: BrowserDesk;
    selected: BrowserTask | undefined;
    /** Its own window: the bar stays, and the screen always fills. */
    own?: boolean;
    /** What the bar shows first; told whether the full screen is on, where no menu can open. */
    lead?: Snippet<[full: boolean]>;
    /** The page's own control button, which gets the focus back when the bar is not there. */
    controlId?: string;
  };
  let { desk, selected, own = false, lead, controlId }: Props = $props();

  const uid = $props.id();
  const barId = `${uid}-control`;
  let root = $state<HTMLDivElement>();
  let full = $state(false);
  const bar = $derived(own || full);
  const steering = $derived(!desk.control ? null : desk.control.takeover && selected ? `You control the tab of ${taskOwner(selected)}. The agent waits.` : "You control the browser.");

  /** Not every browser has a full screen for a page (iPhone); then the button does nothing worse than nothing. */
  export function toggleFull(): void {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root?.requestFullscreen?.().catch(() => {});
  }
  $effect(() => {
    const note = () => (full = document.fullscreenElement === root);
    document.addEventListener("fullscreenchange", note);
    return () => document.removeEventListener("fullscreenchange", note);
  });
  // In control over the whole monitor these keys belong to the website, not to the operator's browser:
  // Ctrl+W would close the console. Holding Escape still leaves the full screen.
  $effect(() => {
    const keyboard = (navigator as Navigator & { keyboard?: { lock?: (keys: string[]) => Promise<void>; unlock?: () => void } }).keyboard;
    if (!full || !desk.control || !keyboard?.lock) return;
    void keyboard.lock(["Escape", "KeyW", "KeyT", "KeyN"]).catch(() => {});
    return () => keyboard.unlock?.();
  });
</script>

<div bind:this={root} class="flex min-h-0 min-w-0 flex-1 flex-col bg-background" data-testid="browser-stage">
  {#if bar}
    <div class="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1.5 border-b px-3 py-1.5">
      <div class="flex min-w-[min(100%,12rem)] flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        {#if lead}{@render lead(full)}{:else if !steering}<p class="text-body font-medium [overflow-wrap:anywhere]">{selected?.name ?? "Browser"}</p>{/if}
        {#if steering}<p class="text-body font-medium" role="status">{steering}</p>{/if}
      </div>
      <IconAction label={full ? "Leave full screen" : "Full screen"} onclick={toggleFull}>{#if full}<Minimize aria-hidden="true" />{:else}<Maximize aria-hidden="true" />{/if}</IconAction>
      <BrowserControls {desk} {selected} id={barId} />
    </div>
  {:else if steering}<p class="border-b px-4 py-2 text-body font-medium md:px-6 lg:px-8" role="status">{steering}</p>{/if}
  {#if desk.take.error}<div class="p-3"><StateBlock state="error" message="Could not take the browser over" cause={desk.take.error} /></div>{/if}
  {#if desk.give.error}<div class="p-3"><StateBlock state="error" message="Could not give the browser back" cause={desk.give.error} onRetry={desk.giveBack} /></div>{/if}
  <BrowserScreen
    control={desk.control !== null}
    task={selected?.id}
    takeover={desk.control?.takeover?.id}
    class={cn(bar ? "min-h-48 flex-1" : "max-lg:aspect-[16/10] lg:min-h-48 lg:flex-1")}
    onLeave={() => document.getElementById(bar || !controlId ? barId : controlId)?.focus()}
    onEnded={desk.ended}
  />
</div>
