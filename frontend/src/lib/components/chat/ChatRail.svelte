<script lang="ts">
  /** The folded sidebar of the chat: its places as icons. The conversations themselves open as a sheet over the page. */
  import Brain from "@lucide/svelte/icons/brain";
  import CalendarClock from "@lucide/svelte/icons/calendar-clock";
  import MessagesSquare from "@lucide/svelte/icons/messages-square";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import type { Component } from "svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { sideCell, sideRow } from "#lib/components/layout/side-rows.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import * as Tooltip from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import ConversationList from "./ConversationList.svelte";
  import { chatUi } from "./state.svelte.ts";
  import { useUnread } from "./unread.svelte.ts";

  const path = $derived(page.url.pathname);
  const fresh = $derived(path === resolve("chat"));
  const scheduled = $derived(path === resolve("chat/scheduled"));
  const unread = useUnread(() => (path.includes("/chat/project/") ? null : ((page.params as { id?: string }).id ?? null)));
</script>

{#snippet entry(label: string, Icon: Component, at: { href: string } | { onclick: () => void }, current = false)}
  <Tooltip.Root>
    <Tooltip.Trigger>
      {#snippet child({ props })}
        <svelte:element
          this={"href" in at ? "a" : "button"}
          {...props}
          {...at}
          type={"href" in at ? undefined : "button"}
          class={cn(sideRow, current ? "bg-card text-primary shadow-panel" : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground")}
          aria-current={current ? "page" : undefined}
        ><span class={sideCell}><Icon class="h-4 w-4" aria-hidden="true" /></span><span class="sr-only">{label}</span></svelte:element>
      {/snippet}
    </Tooltip.Trigger>
    <Tooltip.Portal><Tooltip.Content side="right" sideOffset={8}>{label}</Tooltip.Content></Tooltip.Portal>
  </Tooltip.Root>
{/snippet}

<div class="min-h-0 flex-1 space-y-px px-3 pt-1">
  {@render entry("New chat", SquarePen, { href: resolve("chat") }, fresh)}
  <div class="relative">
    {@render entry(unread.count ? `Conversations, ${unread.count} unread` : "Conversations", MessagesSquare, { onclick: () => (chatUi.list = true) }, !fresh && !scheduled)}
    {#if unread.count}<span class="pointer-events-none absolute right-1 top-1 h-2 w-2 rounded-full bg-primary ring-2 ring-canvas" aria-hidden="true"></span>{/if}
  </div>
</div>
<div class="shrink-0 space-y-px px-3 pt-2">
  {@render entry("Scheduled", CalendarClock, { href: resolve("chat/scheduled") }, scheduled)}
  {@render entry("Chat settings", Brain, { onclick: () => (chatUi.memory = true) })}
</div>

<Sheet.Root bind:open={chatUi.list}>
  <Sheet.Content side="left" class="sidebar-surface flex w-80 flex-col bg-canvas overflow-hidden p-0 pb-3 sm:p-0 sm:pb-3">
    <Sheet.Header class="flex h-14 shrink-0 justify-center px-5"><Sheet.Title class="text-body font-semibold">Conversations</Sheet.Title><Sheet.Description class="sr-only">Projects and conversations of Iris Chat</Sheet.Description></Sheet.Header>
    <ConversationList />
  </Sheet.Content>
</Sheet.Root>
