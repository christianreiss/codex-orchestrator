import type { Node } from "@xyflow/svelte";
import type { MemoryGraphNode, MemoryScope } from "#lib/api/memories.ts";
import type { AtlasRegion } from "./atlas-layout.ts";

export type AtlasNodeData = {
  /** A memory, a tag or an author; `region` instead for an owner's area behind its memories. */
  memory?: MemoryGraphNode;
  region?: AtlasRegion;
  /** Something else is pointed at and this has nothing to do with it. */
  dimmed: boolean;
  onSelect: (node: MemoryGraphNode) => void;
};
export type AtlasFlowNode = Node<AtlasNodeData, "atlas">;

/** Who finds a memory, in words. */
export const SCOPE_LABEL: Record<MemoryScope, string> = { shared: "Whole fleet", project: "One project", host: "One host" };

/** The owner by name where there is one: a project's slug, a host's name, else the whole fleet. */
export const memoryReach = (memory: Pick<MemoryGraphNode, "scope" | "host" | "project_slug">): string =>
  (memory.scope === "project" ? memory.project_slug : memory.scope === "host" ? memory.host : null) ?? SCOPE_LABEL[memory.scope ?? "shared"];

/** The key agents use for it: a slug fleet-wide, a memory key in a project or on a host. */
export const memoryKey = (node: MemoryGraphNode): string => node.memory_id ?? node.key ?? node.label ?? node.id;
