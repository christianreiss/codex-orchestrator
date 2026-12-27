<script lang="ts">
  /** A titled block on the page surface, set apart by space alone. One line of description at most. */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    title: string;
    description?: string;
    id?: string;
    /** Destructive blocks sit last on the page under a rule; the heading stays in the text ink (C1: red is for the confirm, not a calm page). */
    danger?: boolean;
    /** The page header already names this section: no heading or description here; the region keeps `title` as its accessible name. */
    hideTitle?: boolean;
    actions?: Snippet;
    children?: Snippet;
    class?: string;
  };
  let { title, description, id, danger = false, hideTitle = false, actions, children, class: className }: Props = $props();
</script>

<section {id} aria-label={hideTitle ? title : undefined} class={cn("min-w-0 scroll-mt-20", danger && "border-t pt-6", className)}>
  {#if hideTitle}
    {#if actions}<div class="mb-3 flex flex-wrap items-center justify-end gap-2">{@render actions()}</div>{/if}
  {:else}
    <div class="mb-3 flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div class="min-w-0">
        <h2 class="text-h2">{title}</h2>
        {#if description}<p class="text-body-sm text-muted-foreground">{description}</p>{/if}
      </div>
      {#if actions}<div class="flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
    </div>
  {/if}
  {@render children?.()}
</section>
