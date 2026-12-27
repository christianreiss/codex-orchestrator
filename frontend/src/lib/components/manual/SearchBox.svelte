<script lang="ts">
  /** The manual's search field; Enter opens the first article found. */
  import Search from "@lucide/svelte/icons/search";
  import X from "@lucide/svelte/icons/x";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  let { value = $bindable(), first, class: className }: { value: string; first?: string; class?: string } = $props();
  let field = $state<HTMLInputElement | null>(null);
</script>

<form role="search" class={cn("group/search relative", className)} onsubmit={(event) => { event.preventDefault(); if (first) void goto(resolve(`manual/${first}`)); }}>
  <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground transition-colors group-focus-within/search:text-foreground" aria-hidden="true" />
  <Input bind:ref={field} bind:value type="search" placeholder="Search the manual" aria-label="Search the manual" autocomplete="off" class={cn("pl-9 [&::-webkit-search-cancel-button]:hidden", value && "pr-9")} />
  {#if value}<button type="button" class="absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Clear search" onclick={() => { value = ""; field?.focus(); }}><X class="h-4 w-4" aria-hidden="true" /></button>{/if}
</form>
