<script lang="ts">
  /** The one control row of a list: search, quick views, one Filter button, what is left, and the row's own action. */
  import { untrack, type Snippet } from "svelte";
  import Search from "@lucide/svelte/icons/search";
  import X from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { showSearch } from "./list-search.svelte.ts";

  type Props = {
    search?: string;
    searchPlaceholder?: string;
    /** "3 of 12" while something narrows the list, or what holds for all of it ("Claude only"). Shown after the filters. */
    count?: string;
    filters?: Snippet;
    actions?: Snippet;
    /** A search or filter narrows the list; shows "Clear filters" when `onClearFilters` is set. */
    filtersActive?: boolean;
    onClearFilters?: () => void;
    class?: string;
  };
  let { search = $bindable(), searchPlaceholder = "Search", count, filters, actions, filtersActive = false, onClearFilters, class: className }: Props = $props();
  let field = $state<HTMLInputElement | null>(null);
  $effect(() => { const term = search?.trim(); if (term) return untrack(() => showSearch(term)); });
</script>

<div class={cn("flex flex-wrap items-center gap-2", className)} role="search">
  {#if search !== undefined}
    <div class="group/search relative min-w-[min(10rem,100%)] flex-1 sm:max-w-72">
      <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground transition-colors group-focus-within/search:text-foreground" aria-hidden="true" />
      <Input bind:ref={field} bind:value={search} placeholder={searchPlaceholder} aria-label={searchPlaceholder} class={cn("pl-9", search && "pr-9")} />
      {#if search}<button type="button" class="absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Clear search" onclick={() => { search = ""; field?.focus(); }}><X class="h-4 w-4" aria-hidden="true" /></button>{/if}
    </div>
  {/if}
  {@render filters?.()}
  {#if filtersActive && onClearFilters}<Button variant="ghost" size="sm" onclick={onClearFilters}>Clear filters</Button>{/if}
  {#if count}<span class="px-1 text-body-sm tabular-nums text-muted-foreground" aria-live="polite">{count}</span>{/if}
  {#if actions}<div class="ml-auto flex flex-wrap items-center gap-2">{@render actions()}</div>{/if}
</div>
