<script lang="ts">
  /**
   * One group of Agents list rows under its heading with the count. A list, not a landmark: the
   * conversation pane owns the "Needs you" region name. With `ontoggle` the heading opens and closes it.
   */
  import type { Snippet } from "svelte";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    id: string;
    title: string;
    /** Left out while it is not known (a closed section that was never read). */
    count?: number;
    /** Needs you is the one amber heading. */
    tone?: "muted" | "attention";
    /** The list is folded to avatars: the title is read, a hairline shows. */
    rail?: boolean;
    open?: boolean;
    ontoggle?: () => void;
    children: Snippet;
  };
  let { id, title, count, tone = "muted", rail = false, open = true, ontoggle, children }: Props = $props();
</script>

{#snippet words()}{title}{#if count !== undefined}<span class="font-medium tabular-nums">{" "}{count}</span>{/if}{/snippet}

<div class={rail ? "border-t pt-2 first:border-t-0 first:pt-0 [&+&]:mt-2" : "pb-2"}>
  <h3 {id} class={cn(rail && !ontoggle ? "sr-only" : "sticky top-0 z-10 bg-background text-caption font-semibold", tone === "attention" ? "text-warning" : "text-muted-foreground", !rail && !ontoggle && "px-3 pb-1.5 pt-2")}>
    {#if ontoggle}
      <button type="button" class={cn("flex w-full items-center gap-1.5 rounded-md outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", rail ? "min-h-8 justify-center" : "min-h-9 px-3 text-left")} aria-expanded={open} aria-controls={open ? `${id}-rows` : undefined} onclick={ontoggle}>
        {#if !rail}<ChevronRight class={cn("-ml-1 h-4 w-4 transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />{/if}<span>{@render words()}</span>
      </button>
    {:else}{@render words()}{/if}
  </h3>
  {#if open}<ul id="{id}-rows" aria-labelledby={id} class="space-y-px">{@render children()}</ul>{/if}
</div>
