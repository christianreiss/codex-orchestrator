<script lang="ts">
  /**
   * Where you are among the matching memories, and the way on. The list pages through the loaded window
   * of 500; a further window is offered once this one is used up.
   */
  import ChevronLeft from "@lucide/svelte/icons/chevron-left";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { IconAction } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { GRAPH_LIMIT, GRAPH_RENDER_LIMIT, PAGE_SIZE, type MemoriesState } from "./memories-state.svelte";

  let { state }: { state: MemoriesState } = $props();
  const loaded = $derived(state.memoryNodes.length);
  const paged = $derived(!state.showMap && loaded > PAGE_SIZE);
  const visible = $derived(
    !state.query.isLoading && !state.query.isError && loaded > 0 && (state.serverHasMore || paged || (state.showMap && state.graphIsCapped)),
  );
  const first = $derived(state.windowStart + state.tablePage * PAGE_SIZE + 1);
  const last = $derived(Math.min(state.windowStart + Math.min((state.tablePage + 1) * PAGE_SIZE, loaded), Math.max(state.matchCount, first)));
  const lastPage = $derived(!paged || state.tablePage >= state.tablePageCount - 1);
  const total = $derived(state.matchCount.toLocaleString());
</script>

{#if visible}
  <div class="flex flex-wrap items-center justify-between gap-3 text-body-sm text-muted-foreground">
    <p class="tabular-nums">
      {#if !state.showMap}{first.toLocaleString()}–{last.toLocaleString()} of {total}
      {:else if state.graphIsCapped}The map shows the newest {GRAPH_RENDER_LIMIT} of {total}. The list has them all.
      {:else}{loaded} of {total} loaded{/if}
    </p>
    <div class="flex items-center gap-1">
      {#if state.cursorHistory.length > 0 && (state.showMap || state.tablePage === 0)}
        <Button size="sm" variant="outline" onclick={() => state.previousServerPage()}><ChevronLeft class="h-4 w-4" />Previous {GRAPH_LIMIT}</Button>
      {/if}
      {#if paged}
        <IconAction label="Previous page" size="sm" side="top" disabled={state.tablePage === 0} onclick={() => (state.tablePage = Math.max(0, state.tablePage - 1))}><ChevronLeft aria-hidden="true" /></IconAction>
        <IconAction label="Next page" size="sm" side="top" disabled={lastPage} onclick={() => (state.tablePage = Math.min(state.tablePageCount - 1, state.tablePage + 1))}><ChevronRight aria-hidden="true" /></IconAction>
      {/if}
      {#if state.query.data?.next_cursor && (state.showMap || lastPage)}
        <Button size="sm" variant="outline" onclick={() => state.nextServerPage()}>Next {GRAPH_LIMIT}<ChevronRight class="h-4 w-4" /></Button>
      {/if}
    </div>
  </div>
{/if}
