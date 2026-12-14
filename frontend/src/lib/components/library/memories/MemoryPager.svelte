<script lang="ts">
  /**
   * Where you are among the matching memories, and the controls to move through
   * them. One count (the true match total) and one kind of page: the table pages
   * through the loaded window of 500, and a further window is offered only once
   * this one is used up.
   */
  import ChevronLeft from "@lucide/svelte/icons/chevron-left";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { GRAPH_LIMIT, GRAPH_RENDER_LIMIT, PAGE_SIZE, type MemoriesState } from "./memories-state.svelte";

  let { state }: { state: MemoriesState } = $props();
  const loaded = $derived(state.memoryNodes.length);
  const tablePaged = $derived(!state.showMap && loaded > PAGE_SIZE);
  const visible = $derived(
    !state.query.isLoading && !state.query.isError && loaded > 0 && (state.serverHasMore || tablePaged || (state.showMap && state.graphIsCapped)),
  );
  const noun = $derived(state.matchCount === 1 ? "memory" : "memories");
  const firstShown = $derived(state.windowStart + state.tablePage * PAGE_SIZE + 1);
  const lastShown = $derived(Math.min(state.windowStart + Math.min((state.tablePage + 1) * PAGE_SIZE, loaded), Math.max(state.matchCount, firstShown)));
  const lastTablePage = $derived(!tablePaged || state.tablePage >= state.tablePageCount - 1);
  const windowExhausted = $derived(state.showMap || lastTablePage);
  const total = $derived(state.matchCount.toLocaleString());
</script>

{#if visible}
  <div class="flex flex-wrap items-center justify-between gap-3 text-body-sm text-muted-foreground">
    <p>
      {#if !state.showMap}
        {firstShown.toLocaleString()}–{lastShown.toLocaleString()} of {total} {noun}
      {:else if state.graphIsCapped}
        Map shows the newest {GRAPH_RENDER_LIMIT} of the {loaded} loaded ({total} {noun} match). Switch to the list for the rest.
      {:else}
        {loaded} of {total} {noun} loaded
      {/if}
    </p>
    <div class="flex items-center gap-1">
      {#if tablePaged}
        <Button size="sm" variant="outline" aria-label="Previous table page" disabled={state.tablePage === 0} onclick={() => (state.tablePage = Math.max(0, state.tablePage - 1))}>
          <ChevronLeft class="h-4 w-4" />
        </Button>
        <Button size="sm" variant="outline" aria-label="Next table page" disabled={state.tablePage >= state.tablePageCount - 1} onclick={() => (state.tablePage = Math.min(state.tablePageCount - 1, state.tablePage + 1))}>
          <ChevronRight class="h-4 w-4" />
        </Button>
      {/if}
      {#if state.cursorHistory.length > 0 && (state.showMap || state.tablePage === 0)}
        <Button size="sm" variant="outline" onclick={() => state.previousServerPage()}><ChevronLeft class="h-4 w-4" />Load previous {GRAPH_LIMIT}</Button>
      {/if}
      {#if state.query.data?.next_cursor && windowExhausted}
        <Button size="sm" variant="outline" onclick={() => state.nextServerPage()}>Load next {GRAPH_LIMIT}<ChevronRight class="h-4 w-4" /></Button>
      {/if}
    </div>
  </div>
{/if}
