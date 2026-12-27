<script lang="ts">
  /** The head of an open conversation: the way back (below lg), its picture, its name over one quiet line, icon actions. */
  import type { Snippet } from "svelte";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import XIcon from "@lucide/svelte/icons/x";
  import IconAction from "#lib/components/page/IconAction.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";

  type Props = {
    title: string;
    /** The heading takes the focus when the conversation opens. */
    heading?: HTMLHeadingElement | null;
    /** Left out where nothing lies behind the conversation. */
    onback?: () => void;
    /** Beside something else than a list (the Graph) the way back is a close button of this name, at every width. */
    closeLabel?: string;
    lead: Snippet;
    line: Snippet;
    actions?: Snippet;
  };
  let { title, heading = $bindable(null), onback, closeLabel, lead, line, actions }: Props = $props();
</script>

<!-- With large text the name moves to a row of its own instead of breaking inside. -->
<header class="@container/pane flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-[min(0.5rem,2vw)] py-2 lg:pl-5 lg:pr-4">
  {#if onback && !closeLabel}<Button variant="ghost" size="icon" class="-mr-2 lg:hidden pointer-coarse:size-11" aria-label="Back to conversations" onclick={onback}><ArrowLeftIcon class="h-4 w-4" /></Button>{/if}
  {@render lead()}
  <div class="min-w-[min(7rem,100%)] flex-1">
    <h2 bind:this={heading} tabindex="-1" class="w-fit max-w-full break-words rounded-sm text-body font-semibold outline-hidden focus-visible:ring-2 focus-visible:ring-ring">{title}</h2>
    <div class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-body-sm text-muted-foreground">{@render line()}</div>
  </div>
  {#if actions || closeLabel}<div class="ml-auto flex items-center gap-0.5">{@render actions?.()}{#if closeLabel}<IconAction label={closeLabel} onclick={onback}><XIcon /></IconAction>{/if}</div>{/if}
</header>
