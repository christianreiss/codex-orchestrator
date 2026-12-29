<script lang="ts">
  /**
   * Console or chat: two links at the same place in both modes, and one mark that slides between them. Each
   * leads back to where the operator was (mode-places.ts). In the console it exists only for somebody who may
   * use the chat while the module is on; in the chat always, as the way back.
   */
  import type { Component } from "svelte";
  import { navigating, page } from "$app/state";
  import { resolve } from "$app/paths";
  import PanelsTopLeft from "@lucide/svelte/icons/panels-top-left";
  import { navItem } from "#lib/nav.ts";
  import * as Tooltip from "#lib/components/ui/tooltip/index.ts";
  import { base } from "#lib/utils/base-path.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";
  import { useChatNav } from "./chat-nav.ts";
  import { modeOf, modePlaces, type Mode } from "./mode-places.ts";

  type Props = { /** Icons only, one above the other. */ rail?: boolean; class?: string; onnavigate?: () => void };
  let { rail = false, class: className, onnavigate }: Props = $props();

  const chat = navItem("chat");
  const MODES: { mode: Mode; label: string; icon: Component }[] = [
    { mode: "console", label: "Console", icon: PanelsTopLeft },
    { mode: "chat", label: chat.label, icon: chat.icon },
  ];
  const key = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘" : "Ctrl";
  const chatNav = useChatNav();
  const at = (url: Pick<URL, "pathname">) => modeOf(url.pathname.replace(base, "") || "/");
  const open = $derived(at(page.url));
  // The mark moves with the click, not when the page has arrived.
  const shown = $derived(navigating.to ? at(navigating.to.url) : open);
  let mark = $state<HTMLElement>();
</script>

{#if open === "chat" || chatNav.visible}
  <Tooltip.Provider delayDuration={200}>
    <nav use:slideIndicator={{ active: "[aria-current]", mark }} aria-label="Console or chat" class={cn("relative isolate gap-0.5 rounded-lg bg-foreground/5 p-0.5", rail ? "-mx-0.5 flex w-fit flex-col" : "grid grid-cols-2", className)}>
      <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-card opacity-0 shadow-hairline transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
      {#each MODES as { mode, label, icon: Icon } (mode)}
        {@const active = shown === mode}
        <Tooltip.Root disabled={!rail}>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <a
                {...props}
                href={resolve(modePlaces.target(mode, open).slice(1))}
                data-sveltekit-reset="false"
                class={cn("flex min-h-8 items-center justify-center gap-2 rounded-md text-body outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring", rail && "w-9", active ? "font-semibold text-foreground" : "font-medium text-muted-foreground hover:text-foreground")}
                aria-current={active ? "true" : undefined}
                aria-keyshortcuts={mode === open ? undefined : "Control+J Meta+J"}
                title={rail || mode === open ? undefined : `${label} (${key} J)`}
                onclick={(event) => { (props.onclick as ((event: MouseEvent) => void) | undefined)?.(event); onnavigate?.(); }}
              >
                <Icon class={cn("h-4 w-4 shrink-0", active && "text-primary")} aria-hidden="true" />
                <span class={cn("min-w-0 truncate", rail && "sr-only")}>{label}</span>
              </a>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Portal><Tooltip.Content side="right" sideOffset={8}>{label}{#if mode !== open}<span class="ml-2 font-normal opacity-70">{key} J</span>{/if}</Tooltip.Content></Tooltip.Portal>
        </Tooltip.Root>
      {/each}
    </nav>
  </Tooltip.Provider>
{:else if chatNav.pending}
  <div class={cn(rail ? "h-[4.375rem]" : "h-9", className)} aria-hidden="true"></div>
{/if}
