<script lang="ts">
  /** What stands on the memory map: an owner's region, a memory's card (it opens the memory), a tag or an author as a pill. */
  import { Handle, Position, type NodeProps } from "@xyflow/svelte";
  import Tag from "@lucide/svelte/icons/tag";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { memoryKey, type AtlasFlowNode } from "./atlas-types";
  import { SCOPE_ICON } from "./MemoryReach.svelte";

  let { data, selected }: NodeProps<AtlasFlowNode> = $props();
  const { region, memory: node } = $derived(data);
  const HANDLE = "!h-px !w-px !min-h-0 !min-w-0 !border-0 !bg-transparent";
</script>

{#if region}
  {@const Icon = SCOPE_ICON[region.scope]}
  <div class="h-full w-full rounded-2xl bg-muted px-4 py-3.5">
    <p class="flex min-w-0 items-center gap-2 text-body font-semibold"><Icon class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="truncate" title={region.label}>{region.label}</span><span class="font-normal tabular-nums text-muted-foreground">{region.count}</span></p>
  </div>
{:else if node?.kind === "memory"}
  <Handle type="source" position={Position.Right} class={HANDLE} />
  <button
    type="button"
    class={cn("flex h-full w-full cursor-pointer flex-col justify-center rounded-lg bg-card px-3 text-left shadow-hairline outline-hidden transition-[box-shadow,opacity,background-color] duration-operator hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring", selected && "ring-2 ring-primary", data.dimmed && "opacity-30")}
    onclick={(event) => { event.stopPropagation(); data.onSelect(node); }}
  >
    <span class={cn("block w-full truncate font-medium", node.title ? "text-body-sm" : "font-mono text-caption")}>{node.title || memoryKey(node)}</span>
    <span class="block w-full truncate text-caption font-normal text-muted-foreground">{node.summary || node.preview || ""}</span>
  </button>
{:else if node}
  {@const Icon = node.kind === "host" ? SCOPE_ICON.host : Tag}
  {@const label = node.kind === "engine" ? engineLabel(node.label) : node.label}
  <Handle type="target" position={node.kind === "tag" ? Position.Left : Position.Right} class={HANDLE} />
  <span class={cn("flex h-full", node.kind !== "tag" && "justify-end")}>
    <span class={cn("inline-flex h-full max-w-full items-center gap-1.5 rounded-full bg-secondary px-3 text-body-sm font-medium transition-opacity duration-operator", data.dimmed && "opacity-30")}>
      {#if node.kind === "engine"}<EngineMark engine={node.label} class="h-3.5 w-3.5" />{:else}<Icon class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />{/if}
      <span class="truncate" title={label}>{label}</span>
    </span>
  </span>
{/if}
