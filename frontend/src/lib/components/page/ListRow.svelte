<script lang="ts">
  /**
   * One thing in a `RowList`: its name, one line of facts, its state at the right, and actions that
   * appear with the pointer or the focus. The whole row opens the thing; its name is the link, so the
   * row has one tab stop for it, and the actions stay separate controls.
   */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    title: string;
    /** Set the title in the monospace face: it is an identifier. */
    mono?: boolean;
    /** One line of facts under the title. */
    meta?: string;
    metaContent?: Snippet;
    href?: string;
    onclick?: () => void;
    /** Before the title: an engine mark, a state dot. */
    leading?: Snippet;
    /** After the title: a badge. */
    after?: Snippet;
    /** The row's state, right aligned. */
    trailing?: Snippet;
    /** Icon buttons, quiet until the row is hovered or focused. */
    actions?: Snippet;
    selected?: boolean;
    testId?: string;
    class?: string;
  };
  let { title, mono = false, meta, metaContent, href, onclick, leading, after, trailing, actions, selected = false, testId, class: className }: Props = $props();
  const name = "rounded-sm text-left outline-hidden after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring";
</script>

<li class={cn("relative flex min-h-13 items-center gap-3 rounded-md px-3 py-2.5 transition-colors duration-100", (href || onclick) && "hover:bg-muted", selected && "bg-accent hover:bg-accent", className)} data-row data-testid={testId}>
  {@render leading?.()}
  <div class="min-w-0 flex-1">
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span class={cn("min-w-0 break-words text-body font-medium", mono && "font-mono text-body-sm")}>
        {#if href}<a {href} class={name}>{title}</a>{:else if onclick}<button type="button" class={name} {onclick}>{title}</button>{:else}{title}{/if}
      </span>
      {@render after?.()}
    </div>
    {#if metaContent}<div class="text-body-sm text-muted-foreground">{@render metaContent()}</div>{:else if meta}<p class="text-body-sm text-muted-foreground">{meta}</p>{/if}
  </div>
  {#if trailing}<div class="relative shrink-0 text-right text-body-sm text-muted-foreground">{@render trailing()}</div>{/if}
  {#if actions}<div class="row-actions relative z-10 shrink-0">{@render actions()}</div>{/if}
</li>
