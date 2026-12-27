<script lang="ts" generics="T extends { created_at?: string | null }">
  /** A history by day, newest first, drawn like Activity: each day's name stays in view while its entries pass. Ranked search results have no days, so they stand under one heading. */
  import type { Snippet } from "svelte";
  import { byDay } from "#lib/components/logs/event-model.ts";

  type Props = { rows: readonly T[]; key: (row: T) => string | number; /** Heading for results that are sorted by relevance. */ ranked?: string; /** The heading level that follows the page's own. */ level?: 2 | 3; children: Snippet<[T]> };
  let { rows, key, ranked, level = 3, children }: Props = $props();
  const uid = $props.id();
  const groups = $derived(ranked ? [{ id: "ranked", label: ranked, rows }] : byDay(rows));
</script>

<div class="-mx-3">
  {#each groups as group (group.id)}
    <section aria-labelledby="{uid}-{group.id}">
      <svelte:element this={`h${level}`} id="{uid}-{group.id}" class="sticky top-[var(--page-top)] z-10 flex h-8 items-center bg-muted px-3 text-body-sm font-semibold">{group.label}</svelte:element>
      <ul class="divide-y">{#each group.rows as row (key(row))}{@render children(row)}{/each}</ul>
    </section>
  {/each}
</div>
