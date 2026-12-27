<script lang="ts">
  /**
   * The button that opens and closes Chatty: a row of the sidebar and of the phone menu. Its state
   * comes from the panel (`chattyDock.launcher`), so it is honest while the panel is closed; nothing is
   * rendered while Chatty is not available to this operator. On the Chatty page the conversation is
   * the page itself: the row is then its marked menu entry.
   */
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { cn } from "#lib/utils/cn.ts";
  import ChattyMascot from "../chatty/ChattyMascot.svelte";
  import { chattyDock as dock, type ChattyLauncherState } from "../chatty/dock.svelte";

  type Props = { rail?: boolean; class?: string; cell?: string; /** How the menu around it marks the current page. */ current?: string; onopen?: () => void };
  let { rail = false, class: className, cell = "grid h-9 w-9 shrink-0 place-items-center", current = "bg-card shadow-panel", onopen }: Props = $props();

  const state = $derived(dock.launcher);
  const onChattyPage = $derived(page.url.pathname.replace(base, "") === "/assistant");
  const row = "relative flex min-h-9 w-full items-center rounded-md text-left text-body outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring";

  function toggle(): void {
    if (dock.open) { window.dispatchEvent(new CustomEvent("codex:toggle-chatty")); return; }
    onopen?.();
    window.dispatchEvent(new CustomEvent("codex:open-chatty"));
  }
</script>

{#snippet entry(state: ChattyLauncherState)}
  <span class={cell}><ChattyMascot size={20} pose={state.pose} /></span>
  <span class={cn("min-w-0 truncate", rail && "sr-only")}>Ask Chatty</span>
  {#if state.note}<span class="sr-only">, {state.note}</span>{/if}
  {#if state.mark === "needs-you"}
    <span class={cn("needs-you grid shrink-0 place-items-center rounded-full bg-attention font-semibold leading-none text-attention-foreground", rail ? "absolute right-0.5 top-0.5 h-3.5 w-3.5 text-[10px]" : "ml-auto mr-2 h-5 w-5 text-caption")} aria-hidden="true">!</span>
  {:else if state.mark === "working"}
    <span class={cn("working h-2 w-2 shrink-0 rounded-full bg-live", rail ? "absolute right-1 top-1" : "ml-auto mr-3")} aria-hidden="true"></span>
  {:else if state.mark === "offline"}
    {#if rail}<span class="offline absolute right-0.5 top-0.5 h-3 w-3 rounded-full border-2 border-muted-foreground bg-canvas" aria-hidden="true"></span>
    {:else}<span class="offline ml-auto mr-2.5 shrink-0 text-body-sm text-muted-foreground" aria-hidden="true">Offline</span>{/if}
  {/if}
{/snippet}

{#if state && onChattyPage}
  <a href={resolve("assistant")} class={cn(row, current, "font-semibold", className)} aria-current="page" title={rail ? "Ask Chatty" : undefined} onclick={onopen}>{@render entry(state)}</a>
{:else if state}
  <button type="button" data-chatty-launcher class={cn("chatty-launcher hover:bg-foreground/5", row, dock.open && "bg-foreground/5", className)} aria-expanded={dock.open} aria-keyshortcuts="c" title={rail ? `Ask Chatty${state.note ? ` · ${state.note}` : ""} (C)` : undefined} onclick={toggle}>{@render entry(state)}</button>
{/if}
