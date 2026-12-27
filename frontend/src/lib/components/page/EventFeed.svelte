<script lang="ts">
  /** Filters on top, rows below, a pager at the bottom. For append-only histories. */
  import type { Snippet } from "svelte";
  import ChevronLeft from "@lucide/svelte/icons/chevron-left";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { Button } from "#lib/components/ui/button/index.ts";

  type Props = {
    filters?: Snippet;
    children: Snippet;
    page: number;
    pageCount: number;
    onPage: (next: number) => void;
  };
  let { filters, children, page, pageCount, onPage }: Props = $props();
</script>

<div class="space-y-4">
  {@render filters?.()}
  {@render children()}
  {#if pageCount > 1}
    <nav class="flex items-center justify-center gap-3 pt-2 text-body-sm tabular-nums text-muted-foreground" aria-label="Pages">
      <Button size="icon-sm" variant="outline" disabled={page <= 1} aria-label="Previous" title="Previous" onclick={() => onPage(page - 1)}><ChevronLeft class="h-4 w-4" aria-hidden="true" /></Button>
      <span>Page {page} of {pageCount}</span>
      <Button size="icon-sm" variant="outline" disabled={page >= pageCount} aria-label="Next" title="Next" onclick={() => onPage(page + 1)}><ChevronRight class="h-4 w-4" aria-hidden="true" /></Button>
    </nav>
  {/if}
</div>
