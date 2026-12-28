<script lang="ts">
  /**
   * The browser's screen, live. Watching sends no input; in `control` the operator's keys and pointer go
   * to the browser. The viewer is loaded with the first screen, not with the console.
   *
   * What is typed there never reaches the console's own shortcuts. A screen that takes every key would trap the keyboard, so Shift+Escape always leaves it (`onLeave`).
   */
  import type RFB from "@novnc/novnc";
  import ClipboardPaste from "@lucide/svelte/icons/clipboard-paste";
  import { MediaQuery } from "svelte/reactivity";
  import { untrack } from "svelte";
  import { IconAction, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    control: boolean;
    /** The task whose page the screen follows while watching. */
    task?: string;
    /** The takeover this screen belongs to; giving it back closes the screen. */
    takeover?: string;
    /** Leave the screen by keyboard. */
    onLeave: () => void;
    /** A controlled screen ended: given back, expired, or cut off. */
    onEnded: () => void;
    /** How much room the picture takes; it scales to fit and keeps its shape. */
    class?: string;
  };
  let { control, task, takeover, onLeave, onEnded, class: className }: Props = $props();

  const uid = $props.id();
  const touch = new MediaQuery("pointer: coarse");
  let target = $state<HTMLDivElement>();
  let phase = $state<"loading" | "on" | "gone">("loading");
  let attempt = $state(0);
  let text = $state("");
  let screen: RFB | null = null;

  const address = $derived.by(() => {
    const query = new URLSearchParams({ mode: control ? "control" : "view" });
    if (!control && task) query.set("task", task);
    if (control && takeover) query.set("takeover", takeover);
    return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/admin/browser/display?${query}`;
  });

  $effect(() => {
    const element = target;
    const url = address;
    void attempt;
    if (!element) return;
    const steer = untrack(() => control);
    let stopped = false;
    let mine: RFB | null = null;
    phase = "loading";
    void import("@novnc/novnc").then(({ default: Viewer }) => {
      if (stopped) return;
      mine = new Viewer(element, url, { shared: true, wsProtocols: ["binary"] });
      mine.viewOnly = !steer;
      mine.scaleViewport = true;
      mine.focusOnClick = steer;
      mine.background = "transparent";
      mine.addEventListener("connect", () => {
        phase = "on";
        if (steer) mine?.focus();
      });
      mine.addEventListener("disconnect", () => {
        if (stopped) return;
        screen = null;
        // Given back, expired or cut off: either way the operator no longer steers.
        if (steer) untrack(() => onEnded)();
        else phase = "gone";
      });
      screen = mine;
    }, () => { if (!stopped) phase = "gone"; });
    return () => {
      stopped = true;
      if (screen === mine) screen = null;
      mine?.disconnect();
      element.replaceChildren();
    };
  });

  /** Through the browser's own clipboard, so every character arrives, whatever the keyboard layout. */
  function put(value: string): void {
    if (!screen || !value) return;
    screen.clipboardPasteFrom(value);
    // The far side takes the text first, then the keys.
    setTimeout(() => {
      screen?.sendKey(0xffe3, "ControlLeft", true);
      screen?.sendKey(0x76, "KeyV");
      screen?.sendKey(0xffe3, "ControlLeft", false);
    }, 150);
  }
  async function paste(): Promise<void> {
    put(await navigator.clipboard.readText().catch(() => ""));
    screen?.focus();
  }
  function leave(event: KeyboardEvent): void {
    if (!control || event.key !== "Escape" || !event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    screen?.blur();
    onLeave();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class={cn("relative w-full overflow-hidden border-2 border-transparent bg-muted", control && "border-primary", className)} role="group" aria-label={control ? "Browser screen, you control it. Shift Escape leaves it." : "Browser screen, live"} onkeydowncapture={leave} onkeydown={(event) => { if (control) event.stopPropagation(); }} data-testid="browser-screen" data-phase={phase}>
  <!-- Covered while it connects, never hidden: a hidden screen could not take the focus, and the first keys would go to the console. -->
  <div bind:this={target} class="absolute inset-0"></div>
  {#if phase === "loading"}<div class="absolute inset-0 grid place-items-center bg-muted text-body-sm text-muted-foreground" role="status">Connecting to the screen…</div>
  {:else if phase === "gone"}<div class="absolute inset-0 grid grid-cols-1 items-center overflow-y-auto bg-muted p-4"><StateBlock state="error" message="The screen was disconnected" onRetry={() => (attempt += 1)} retryLabel="Retry the screen" /></div>{/if}
</div>
{#if control && phase === "on"}
  <div class="flex flex-wrap items-end gap-3 border-t px-3 py-2">
    {#if touch.current}
      <form class="flex min-w-0 flex-1 items-end gap-2" onsubmit={(event) => { event.preventDefault(); put(text); text = ""; }}>
        <div class="min-w-0 flex-1 space-y-1.5"><Label for="{uid}-text">Text for the page</Label><Input id="{uid}-text" bind:value={text} type="password" autocomplete="off" /></div>
        <Button type="submit" variant="outline">Type it</Button>
      </form>
    {:else}
      <p class="text-body-sm text-muted-foreground"><kbd class="font-mono text-caption">Shift Esc</kbd> leaves the screen.</p>
      <IconAction label="Paste your clipboard into the page" onclick={() => void paste()} class="ml-auto"><ClipboardPaste aria-hidden="true" /></IconAction>
    {/if}
  </div>
{/if}
