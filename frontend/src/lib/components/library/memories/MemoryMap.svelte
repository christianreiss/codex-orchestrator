<script lang="ts">
  /** The memories as a map: who finds them always, tags and authors on demand. It fills the rest of the window. */
  import { StateBlock } from "#lib/components/page/index.ts";
  import MemoryGraph from "#lib/components/memories/MemoryGraph.svelte";
  import type { MemoriesState } from "./memories-state.svelte";

  let { state }: { state: MemoriesState } = $props();
</script>

{#if state.query.isLoading}
  <StateBlock state="loading" message="Loading the map" rows={6} />
{:else if state.query.isError}
  <StateBlock state="error" cause={state.query.error} message={`Could not load the map: ${state.query.error.message}`} onRetry={() => void state.query.refetch()} />
{:else if state.memoryNodes.length === 0 && state.hasFilters}
  <StateBlock state="no-match" onClearFilters={() => state.clearFilters()} />
{:else if state.memoryNodes.length === 0}
  <StateBlock state="empty" message="No memories yet" description="Agents write down here what they want to find again." />
{:else}
  <MemoryGraph
    nodes={state.mapNodes}
    edges={state.mapEdges}
    selectedNodeId={state.selectedNodeId}
    showTags={state.layers.includes("tags")}
    showProvenance={state.layers.includes("provenance")}
    onToggleLayer={(layer) => state.toggleLayer(layer)}
    onSelect={(node) => state.selectNode(node)}
  />
{/if}
