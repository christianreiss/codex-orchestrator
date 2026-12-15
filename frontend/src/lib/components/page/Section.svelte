<script lang="ts">
  /** A titled block on the page surface. No card, no border: sections are separated by space and a heading. */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    title: string;
    description?: string;
    id?: string;
    /** Destructive blocks get a rule above them and sit last on the page; the heading stays in the text ink (C1: red is for the confirm, not a calm page). */
    danger?: boolean;
    /** The page header already names this section: no heading or description here; the region keeps `title` as its accessible name. */
    hideTitle?: boolean;
    actions?: Snippet;
    children?: Snippet;
    class?: string;
  };
  let { title, description, id, danger = false, hideTitle = false, actions, children, class: className }: Props = $props();
</script>

<section {id} aria-label={hideTitle ? title : undefined} class={cn("scroll-mt-20", danger && "border-t pt-4", className)}>
  {#if hideTitle}
    {#if actions}<div class="mb-2 flex flex-wrap items-center justify-end gap-2">{@render actions()}</div>{/if}
  {:else}
    <div class="mb-2 flex flex-wrap items-end justify-between gap-2">
      <div class="min-w-0">
        <h2 class="text-h2">{title}</h2>
        {#if description}<p class="mt-0.5 text-body-sm text-muted-foreground">{description}</p>{/if}
      </div>
      {#if actions}<div class="flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
    </div>
  {/if}
  {@render children?.()}
</section>
