<script lang="ts">
  /** One quiet line for what happened beside the words: thinking, a search, a tool. It opens to its detail. */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = { label: string; live?: boolean; line?: string; failed?: boolean; children?: Snippet };
  let { label, live = false, line = "", failed = false, children }: Props = $props();
  let open = $state(false);
  const look = "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md text-left text-body-sm text-muted-foreground pointer-coarse:min-h-11";
</script>

<div class="my-1.5 min-w-0">
  {#snippet words()}
    {#if live}<span class="live-dot shrink-0" aria-hidden="true"></span>{/if}
    <span class={cn("shrink-0 max-w-full truncate", failed && "text-destructive")}>{label}</span>
    {#if live && line && !open}<span class="min-w-0 flex-1 truncate">{line}</span>{/if}
  {/snippet}
  {#if children}
    <button type="button" class={cn(look, "outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring")} aria-expanded={open} onclick={() => (open = !open)}>
      {@render words()}<ChevronRight class={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />
    </button>
    {#if open}<div class="mb-2 mt-1 border-l pl-3">{@render children()}</div>{/if}
  {:else}
    <p class={look}>{@render words()}</p>
  {/if}
</div>
