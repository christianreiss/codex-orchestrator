<script lang="ts">
  /** The memory map: one region per owner; tags and authors join in on demand and light up what they belong to. */
  import { Background, BackgroundVariant, Controls, MiniMap, Panel, SvelteFlow, type Edge } from "@xyflow/svelte";
  import "@xyflow/svelte/dist/style.css";
  import { mode } from "mode-watcher";
  import { MediaQuery } from "svelte/reactivity";
  import type { MemoryGraphEdge, MemoryGraphNode } from "#lib/api/memories.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import MapFrame from "./MapFrame.svelte";
  import MemoryGraphNodeComponent from "./MemoryGraphNode.svelte";
  import { layoutAtlas, type Box } from "./atlas-layout";
  import type { AtlasFlowNode } from "./atlas-types";

  type Layer = "tags" | "provenance";
  type Props = {
    nodes: MemoryGraphNode[];
    edges: MemoryGraphEdge[];
    selectedNodeId?: string | null;
    showTags?: boolean;
    showProvenance?: boolean;
    onToggleLayer: (layer: Layer) => void;
    onSelect: (node: MemoryGraphNode) => void;
  };
  let { nodes, edges, selectedNodeId = null, showTags = false, showProvenance = false, onToggleLayer, onSelect }: Props = $props();

  const nodeTypes = { atlas: MemoryGraphNodeComponent };
  const FIT = { padding: 0.06, maxZoom: 1 };
  /** The whole map is too small to read on a phone: there it opens at its beginning, and the frame button shows all of it. */
  const phone = new MediaQuery("max-width: 639px");
  const START = { x: 8, y: 60, zoom: 0.85 };
  /** More lines than this block the browser. */
  const MAX_LINES = 750;

  const lines = $derived(edges.filter((edge) => (edge.type === "tagged_with" ? showTags : edge.type === "written_by" || edge.type === "from_engine" ? showProvenance : false)));
  const tooDense = $derived(lines.length > MAX_LINES);
  const layout = $derived.by(() => {
    if (tooDense) return { regions: [], places: [] };
    const joined = new Set(lines.map((edge) => edge.target));
    const beside = nodes.filter((node) => joined.has(node.id));
    return layoutAtlas(nodes.filter((node) => node.kind === "memory"), beside.filter((node) => node.kind !== "tag"), beside.filter((node) => node.kind === "tag"), lines);
  });

  const shape = $derived([showTags, showProvenance, ...layout.regions.map((region) => region.id)].join());

  // Pointing at anything that has lines shows only what it is joined to.
  let pointed = $state<string | null>(null);
  const near = $derived(new Set(lines.filter((edge) => edge.source === pointed || edge.target === pointed).flatMap((edge) => [edge.source, edge.target])));

  const still = { type: "atlas" as const, draggable: false, selectable: false, focusable: false };
  const place = (box: Box) => ({ position: { x: box.x, y: box.y }, width: box.width, height: box.height, style: `width: ${box.width}px; height: ${box.height}px;` });
  const flowNodes = $derived<AtlasFlowNode[]>([
    ...layout.regions.map((region) => ({ ...still, ...place(region), id: region.id, zIndex: -1, data: { region, dimmed: false, onSelect } })),
    ...layout.places.map((item) => ({ ...still, ...place(item), id: item.node.id, zIndex: 1, selected: item.node.id === selectedNodeId, data: { memory: item.node, dimmed: near.size > 0 && !near.has(item.node.id), onSelect } })),
  ]);
  const flowEdges = $derived<Edge[]>(
    tooDense ? [] : lines.map((edge) => {
      const lit = edge.source === pointed || edge.target === pointed;
      return {
        id: edge.id, source: edge.source, target: edge.target, selectable: false, focusable: false, zIndex: 0,
        style: `stroke: hsl(var(${lit ? "--primary" : "--muted-foreground"})); stroke-width: ${lit ? 2 : 1.25}; stroke-opacity: ${lit ? 1 : near.size > 0 ? 0.08 : 0.3};`,
        ariaLabel: edge.type.replace(/_/g, " "),
      };
    }),
  );
</script>

<!-- It fills the rest of the window; on a phone the tab bar takes 4rem of that. -->
<section class="memory-flow relative h-[max(24rem,calc(var(--panel-height)-var(--page-top)-var(--bar)-9.5rem))] overflow-hidden rounded-xl border" aria-label="Memory map">
  {#if tooDense}
    <StateBlock state="empty" message={`${lines.length.toLocaleString()} lines are too many to draw`} description="Switch a layer off or narrow the filter.">
      {#snippet action()}{@render layers()}{/snippet}
    </StateBlock>
  {:else}
    <SvelteFlow
      nodes={flowNodes}
      edges={flowEdges}
      {nodeTypes}
      colorMode={mode.current ?? "light"}
      fitView={!phone.current}
      initialViewport={START}
      fitViewOptions={FIT}
      minZoom={0.12}
      maxZoom={1.8}
      nodesDraggable={false}
      nodesConnectable={false}
      deleteKey={null}
      selectionKey={null}
      multiSelectionKey={null}
      panOnScroll
      zoomOnScroll={false}
      zoomOnPinch
      onlyRenderVisibleElements
      onnodepointerenter={({ node }) => (pointed = node.id)}
      onnodepointerleave={() => (pointed = null)}
    >
      <Background variant={BackgroundVariant.Dots} gap={24} size={1.25} patternColor="hsl(var(--muted-foreground) / 0.16)" />
      <Controls position="bottom-left" showLock={false} fitViewOptions={{ ...FIT, duration: motionMs(250) }} />
      <MapFrame {shape} fit={FIT} start={phone.current && !showTags && !showProvenance ? START : undefined} />
      {#if layout.places.length > 40 && layout.places.length <= 250}
        <MiniMap position="bottom-right" pannable zoomable nodeColor={(node) => (node.id.startsWith("region:") ? "hsl(var(--secondary))" : "hsl(var(--muted-foreground) / 0.45)")} maskColor="hsl(var(--muted) / 0.8)" />
      {/if}
      <Panel position="top-right">{@render layers()}</Panel>
    </SvelteFlow>
  {/if}
</section>

{#snippet layers()}
  <div class="flex gap-1.5" role="group" aria-label="Also show on the map">
    {#each [{ id: "provenance", label: "Who wrote it", on: showProvenance }, { id: "tags", label: "Tags", on: showTags }] as const as layer (layer.id)}
      <Button size="sm" variant="outline" aria-pressed={layer.on} class={layer.on ? "border-primary/40 bg-accent text-accent-foreground hover:bg-accent" : "bg-background"} onclick={() => onToggleLayer(layer.id)}>{layer.label}</Button>
    {/each}
  </div>
{/snippet}

<style>
  .memory-flow :global(.svelte-flow) { --xy-background-color: transparent; }
  .memory-flow :global(.svelte-flow__node) { border: 0; background: transparent; box-shadow: none; }
  .memory-flow :global(.svelte-flow__controls),
  .memory-flow :global(.svelte-flow__minimap) { overflow: hidden; border-radius: var(--radius); background: hsl(var(--background)); box-shadow: var(--shadow-panel); }
  .memory-flow :global(.svelte-flow__controls-button) { border-color: hsl(var(--border)); background: transparent; color: hsl(var(--muted-foreground)); }
  .memory-flow :global(.svelte-flow__controls-button:hover) { background: hsl(var(--secondary)); color: hsl(var(--foreground)); }
  .memory-flow :global(.svelte-flow__attribution) { border-top-left-radius: var(--radius); background: hsl(var(--background)); }
  .memory-flow :global(.svelte-flow__attribution a) { color: hsl(var(--muted-foreground)); }
</style>
